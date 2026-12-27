import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TandoorConfig } from "@tandoor/shared/config";
import { scopeSlug, type WorkerScope } from "@tandoor/shared/scope";
import { PodmanImageMissing, type Podman } from "../workers/podman.js";
import { prepareSarvamSecret } from "./sarvam-secret.js";
import { VoiceServiceNotConfigured, type VoiceEndpointLease } from "./voice-service-connection.js";

const HTTP_STARTUP_TIMEOUT_MS = 30_000;
const IMAGE_REFRESH_INTERVAL_MS = 30_000;
const SERVICES = {
  stt: { imageName: "tandoor-stt", tempSize: "256m" },
  tts: { imageName: "tandoor-tts-sarvam", tempSize: "512m" },
} as const;

export type VoiceServiceKind = keyof typeof SERVICES;
type PublishedIdentity = { tokenHash: string; ready: Promise<void> };
type VoiceEndpoint = { imageId: string; url: string };

export class PodmanVoiceService {
  private readonly name: string;
  private readonly identityDir: string;
  private readonly dataDir: string;
  private readonly shutdown = new AbortController();
  private readonly publishedIdentities = new Map<string, PublishedIdentity>();
  private identities?: Promise<void>;
  private endpoint: VoiceEndpoint | undefined;
  private reconciliation: Promise<VoiceEndpoint> | undefined;
  private imageRefreshTimer: ReturnType<typeof setInterval> | undefined;
  private ttsSecret?: ReturnType<typeof prepareSarvamSecret>;
  private ttsSecretRetired = false;

  constructor(
    private readonly podman: Podman,
    private readonly config: TandoorConfig,
    private readonly kind: VoiceServiceKind,
  ) {
    const instance = config.workerContainerPrefix.replace(/[^A-Za-z0-9_.-]/g, "-");
    this.name = `${instance}-${kind}`;
    this.identityDir = join(config.dataDir, "gateway", `${this.name}-identities`);
    this.dataDir = join(config.dataDir, "gateway", `${this.name}-data`);
  }

  async connect(scope: WorkerScope, token: string): Promise<VoiceEndpointLease> {
    const { signal } = this.shutdown;
    signal.throwIfAborted();
    if (!this.config.allowedUserIds.has(scope.id)) throw new Error("Voice service access is not allowed for this worker.");
    const workerKey = scopeSlug(scope);
    const identity = this.publishIdentity(workerKey, token);
    const [endpoint] = await Promise.all([this.endpoint ?? this.reconcile(), identity.ready]);
    signal.throwIfAborted();
    return {
      url: endpoint.url, token,
      invalidate: (reason) => {
        // An old in-flight request must not evict an already rediscovered endpoint.
        if (this.endpoint === endpoint) this.endpoint = undefined;
        if (reason === "authorization" && this.publishedIdentities.get(workerKey) === identity) {
          this.publishedIdentities.delete(workerKey);
        }
      },
    };
  }

  private publishIdentity(workerKey: string, token: string): PublishedIdentity {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const existing = this.publishedIdentities.get(workerKey);
    if (existing?.tokenHash === tokenHash) return existing;
    const ready = this.writeIdentity(workerKey, tokenHash).catch((error: unknown) => {
      if (this.publishedIdentities.get(workerKey)?.ready === ready) this.publishedIdentities.delete(workerKey);
      throw error;
    });
    const identity = { tokenHash, ready };
    this.publishedIdentities.set(workerKey, identity);
    return identity;
  }

  private async writeIdentity(workerKey: string, tokenHash: string): Promise<void> {
    // Do not publish an identity until obsolete identities have been pruned.
    await this.prepareIdentities();
    this.shutdown.signal.throwIfAborted();
    const path = join(this.identityDir, `${workerKey}.json`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ tokenHash, workerKey })}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  prepareIdentities(): Promise<void> {
    return this.identities ??= this.pruneIdentities().catch((error: unknown) => {
      delete this.identities;
      throw error;
    });
  }

  async start(): Promise<void> {
    await (this.endpoint ?? this.reconcile());
  }

  async removeContainer(): Promise<void> {
    this.endpoint = undefined;
    await this.podman.run(["container", "rm", "--force", "--ignore", "--time", "0", this.name]);
    await this.retireLegacyJobs();
  }

  private reconcile(): Promise<VoiceEndpoint> {
    return this.reconciliation ??= this.reconcileContainer().finally(() => {
      this.reconciliation = undefined;
    });
  }

  close(): void {
    clearInterval(this.imageRefreshTimer);
    this.shutdown.abort();
  }

  private watchImage(): void {
    this.imageRefreshTimer ??= setInterval(() => {
      if (!this.endpoint) return; // The next request will rediscover an invalidated endpoint.
      // An unavailable tag or a failed inspect does not invalidate a running endpoint.
      void this.reconcile().catch(() => undefined);
    }, IMAGE_REFRESH_INTERVAL_MS).unref();
  }

  private async pruneIdentities(): Promise<void> {
    await mkdir(this.identityDir, { recursive: true, mode: 0o700 });
    const allowed = new Set([...this.config.allowedUserIds].map((id) => `${scopeSlug({ kind: "user", id })}.json`));
    const files = await readdir(this.identityDir);
    await Promise.all(files.filter((name) => name.endsWith(".json") && !allowed.has(name))
      .map((name) => rm(join(this.identityDir, name), { force: true })));
  }

  private async retireLegacyJobs(): Promise<void> {
    if (this.kind !== "tts") return;
    // Only called once nothing can be using the old offline store.
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      await rm(join(this.dataDir, `jobs.sqlite3${suffix}`), { force: true });
    }
  }

  private async reconcileContainer(): Promise<VoiceEndpoint> {
    const { kind, name, podman } = this;
    const { signal } = this.shutdown;
    signal.throwIfAborted();
    const keyFile = kind === "tts" ? this.config.sarvamTtsKeyFile : undefined;
    if (kind === "tts" && !keyFile) {
      throw new VoiceServiceNotConfigured(
        "Set TANDOOR_SARVAM_API_KEY_FILE to configure hosted TTS.",
      );
    }
    const { imageName, tempSize } = SERVICES[kind];
    const image = this.config.workerImage.replace(/tandoor-worker(?=[:/]|$)/, imageName);
    if (image === this.config.workerImage) {
      throw new VoiceServiceNotConfigured(`TANDOOR_WORKER_IMAGE must include 'tandoor-worker' to derive the ${kind.toUpperCase()} image name.`);
    }
    const imageId = await podman.imageId(image).catch((error: unknown) => {
      if (error instanceof PodmanImageMissing) throw new VoiceServiceNotConfigured(error.message, { cause: error });
      throw error;
    });
    signal.throwIfAborted();
    if (this.endpoint?.imageId === imageId) return this.endpoint;
    const secret = keyFile
      ? await (this.ttsSecret ??= prepareSarvamSecret(podman, name, keyFile).catch((error: unknown) => {
        delete this.ttsSecret;
        throw error;
      }))
      : undefined;
    await Promise.all([this.prepareIdentities(), mkdir(this.dataDir, { recursive: true, mode: 0o700 })]);
    signal.throwIfAborted();
    const env = `TANDOOR_${kind.toUpperCase()}`;
    const args = [
      "--restart=unless-stopped", "--publish", "127.0.0.1::8000/tcp",
      "--volume", `${this.identityDir}:/tandoor/identities:ro,z`,
      "--volume", `${this.dataDir}:/tandoor/${kind}-data:Z`,
      "--userns=keep-id:uid=1000,gid=1000", "--read-only",
      "--tmpfs", `/tmp:rw,nosuid,nodev,size=${tempSize}`,
      "--cap-drop=all", "--security-opt=no-new-privileges",
      "--pids-limit=128", "--memory=2g", "--cpus=2", "--cpu-shares=512",
      "--env", `${env}_PORT=8000`,
      ...(secret ? ["--secret", secret.mount] : ["--env", "TANDOOR_STT_DATABASE=/tandoor/stt-data/jobs.sqlite3"]),
    ];
    const configHash = createHash("sha256").update(JSON.stringify([...args, image])).digest("hex");
    if (await podman.running(name) && await podman.matchesImageId(name, imageId, configHash) &&
      await podman.portIsOpen(name, "8000/tcp")) {
      await this.retireLegacyJobs();
    } else {
      signal.throwIfAborted();
      // New requests must join reconciliation once the replacement starts.
      await this.removeContainer();
      signal.throwIfAborted();
      await podman.runDetached(["--name", name, "--label", `io.tandoor.config-hash=${configHash}`, ...args, imageId]);
    }
    const url = `http://127.0.0.1:${await podman.hostPort(name, "8000/tcp")}`;
    await waitForVoiceHttp(url, name, signal);
    signal.throwIfAborted();
    this.endpoint = { imageId, url };
    if (secret && !this.ttsSecretRetired) {
      this.ttsSecretRetired = true;
      void secret.retirePrevious().catch(() => console.warn(`Could not remove superseded Sarvam secrets for ${name}.`));
    }
    this.watchImage();
    return this.endpoint;
  }
}

async function waitForVoiceHttp(url: string, name: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + HTTP_STARTUP_TIMEOUT_MS;
  let lastError: unknown;
  while (Date.now() < deadline) {
    let health: unknown;
    try {
      const response = await fetch(`${url}/health`, { signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]) });
      if (response.ok) health = await response.json();
    } catch (error) {
      signal.throwIfAborted();
      lastError = error;
    }
    // The HTTP server can serve persisted results even if inference is loading or broken.
    if (typeof health === "object" && health !== null && "ready" in health && typeof health.ready === "boolean") return;
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) await delay(Math.min(500, remainingMs), undefined, { signal });
  }
  throw new Error(`${name} HTTP service did not become reachable: ${String(lastError ?? "health check timed out")}`);
}
