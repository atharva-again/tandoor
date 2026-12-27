import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, readdir, writeFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { FIXED_THINKING_LEVEL, type TandoorConfig } from "@tandoor/shared/config";
import { createWorkerClient, WORKER_PROTOCOL_VERSION, type HealthResponse, type WorkerClient } from "@tandoor/protocol";
import { workerMcpServersJson } from "@tandoor/shared/mcp-config";
import { scopeSlug, type WorkerScope } from "@tandoor/shared/scope";
import { unary } from "./worker-client.js";
import { Podman } from "./podman.js";
import { PodmanVoiceService, type VoiceServiceKind } from "../voice/podman-voice-service.js";
import type { VoiceEndpointLease } from "../voice/voice-service-connection.js";

const WORKER_STARTUP_TIMEOUT_MS = 30_000;

interface ScopeRecord {
  scope: WorkerScope;
  authToken: string;
  gogKeyringPassword: string;
  credentialGeneration: string;
}

export class PodmanWorkerManager {
  private readonly clients = new Map<string, WorkerClient>();
  private readonly starting = new Map<string, Promise<WorkerClient>>();
  private readonly preparedSecrets = new Map<string, Promise<void>>();
  private readonly records = new Map<string, Promise<ScopeRecord>>();
  private readonly metadataDir: string;
  private readonly scopesDir: string;
  private readonly podman: Podman;
  private readonly workerMcpConfig: string | undefined;
  private readonly voiceServices: Record<VoiceServiceKind, PodmanVoiceService>;
  private sharedAuthSeed?: Promise<void>;
  private closed = false;

  constructor(private readonly config: TandoorConfig) {
    this.workerMcpConfig = workerMcpServersJson(config.mcpServersJson);
    this.metadataDir = join(config.dataDir, "gateway", "scopes");
    this.scopesDir = join(config.dataDir, "scopes");
    this.podman = new Podman(config.podman);
    this.voiceServices = {
      stt: new PodmanVoiceService(this.podman, config, "stt"),
      tts: new PodmanVoiceService(this.podman, config, "tts"),
    };
  }

  async startKnownWorkers(onWorker: (scope: WorkerScope, worker: WorkerClient) => Promise<void>): Promise<void> {
    await mkdir(this.metadataDir, { recursive: true, mode: 0o700 });
    const files = (await readdir(this.metadataDir)).filter((name) => name.endsWith(".json"));
    await Promise.all(files.map(async (file) => {
      if (this.closed) return;
      try {
        const record = await this.readRecord(join(this.metadataDir, file));
        if (!record || !this.config.allowedUserIds.has(record.scope.id)) return;
        const worker = await this.get(record.scope);
        if (!this.closed) await onWorker(record.scope, worker);
      } catch (error) {
        if (!this.closed) console.warn(`Could not warm up worker ${file}:`, error);
      }
    }));
  }

  async get(scope: WorkerScope): Promise<WorkerClient> {
    if (this.closed) throw new Error("The worker manager is closed.");
    const slug = scopeSlug(scope);
    const current = this.clients.get(slug);
    if (current) return current;
    const pending = this.starting.get(slug);
    if (pending) return pending;

    const start = this.startWorker(scope, slug).then((client) => {
      if (this.closed) {
        client.close();
        throw new Error("The worker manager is closed.");
      }
      this.clients.set(slug, client);
      return client;
    });
    this.starting.set(slug, start);
    try {
      return await start;
    } finally {
      this.starting.delete(slug);
    }
  }

  async startVoiceServices(): Promise<void> {
    // A previously configured container can still have jobs even when the gateway no longer submits any.
    if (!this.config.sarvamTtsKeyFile) await this.voiceServices.tts.removeContainer();
    // Revoke stale voice identities even if no new jobs arrive. STT can warm up in the background.
    for (const [kind, service] of Object.entries(this.voiceServices)) {
      const preparation = service.prepareIdentities().then(async () => {
        if (kind === "stt" && this.config.allowedUserIds.size) await service.start();
      });
      void preparation.catch((error: unknown) => {
        if (!this.closed) console.warn(`Could not prepare the ${kind} service:`, error);
      });
    }
  }

  async getVoiceConnection(kind: VoiceServiceKind, scope: WorkerScope): Promise<VoiceEndpointLease> {
    if (this.closed || !this.config.allowedUserIds.has(scope.id)) throw new Error("The voice service is not available to this worker.");
    const { authToken } = await this.ensureRecord(scope, scopeSlug(scope));
    return this.voiceServices[kind].connect(scope, authToken);
  }

  closeClients(): void {
    this.closed = true;
    for (const service of Object.values(this.voiceServices)) service.close();
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }

  private async startWorker(scope: WorkerScope, slug: string): Promise<WorkerClient> {
    const record = await this.ensureRecord(scope, slug);
    const webOAuthClientHash = this.config.googleOAuthWebClientFile
      ? createHash("sha256")
          .update(await readFile(this.config.googleOAuthWebClientFile))
          .digest("hex")
      : "";
    const webOAuthSecretName = webOAuthClientHash
      ? `tandoor-google-web-oauth-${webOAuthClientHash.slice(0, 20)}`
      : undefined;
    const workerConfigHash = createHash("sha256")
      .update(
        JSON.stringify([
          scope,
          this.config.modelProvider,
          this.config.modelId,
          FIXED_THINKING_LEVEL,
          "shared-openai-auth-v1",
          Boolean(this.config.contextDevApiKey),
          Boolean(this.config.browser),
          this.workerMcpConfig ?? "",
          this.config.mcpOAuthRedirectUri,
          this.config.googleOAuthClientFile ?? "",
          webOAuthClientHash,
          this.config.googleOAuthRedirectUri,
          this.config.workerContainerPrefix,
          record.credentialGeneration,
        ]),
      )
      .digest("hex");

    const scopeDir = join(this.scopesDir, slug);
    const sharedAuthDir = join(homedir(), ".local", "share", "tandoor", "shared-openai-auth");
    await mkdir(sharedAuthDir, { recursive: true, mode: 0o700 });
    await this.ensureSharedCodexCredential(sharedAuthDir);
    await mkdir(join(scopeDir, "workspace"), { recursive: true, mode: 0o700 });
    const secretsPath = join(this.metadataDir, `${slug}.env`);
    await this.writeSecrets(secretsPath, record);

    const containerName = `${this.config.workerContainerPrefix}-${slug}`;
    const exists = await this.podman.exists(containerName);
    const running = exists && (await this.podman.running(containerName));
    const containerIsCurrent = running &&
      await this.podman.matches(containerName, this.config.workerImage, workerConfigHash) &&
      await this.podman.portIsOpen(containerName, "50051/tcp");
    if (!containerIsCurrent) {
      if (webOAuthSecretName && this.config.googleOAuthWebClientFile) {
        await this.ensurePodmanSecret(webOAuthSecretName, this.config.googleOAuthWebClientFile);
      }
      if (exists) {
        await this.podman.run(["rm", "--force", containerName]);
        if (await this.podman.exists(containerName)) {
          throw new Error(`Podman did not remove the outdated worker ${containerName}.`);
        }
      }
      const runArgs = [
        "--name",
        containerName,
        "--label",
        `io.tandoor.config-hash=${workerConfigHash}`,
        "--restart=unless-stopped",
        "--publish",
        "127.0.0.1::50051/tcp",
        "--volume",
        `${scopeDir}:/tandoor:Z`,
        "--volume",
        `${sharedAuthDir}:/tandoor/shared-auth:z`,
        ...(this.config.googleOAuthClientFile
          ? [
              "--volume",
              `${this.config.googleOAuthClientFile}:/run/secrets/tandoor-google-oauth-client.json:ro,z`,
            ]
          : []),
        ...(webOAuthSecretName
          ? [
              "--secret",
              `source=${webOAuthSecretName},target=tandoor-google-web-oauth-client.json,type=mount,uid=1000,gid=1000,mode=0400`,
            ]
          : []),
        "--userns=keep-id:uid=1000,gid=1000",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=256m",
        "--cap-drop=all",
        "--security-opt=no-new-privileges",
        "--pids-limit=256",
        "--memory=2g",
        "--cpus=2",
        "--cpu-shares=512",
        "--env-file",
        secretsPath,
        "--env",
        "TANDOOR_DATA_DIR=/tandoor",
        "--env",
        `TANDOOR_SCOPE_KIND=${scope.kind}`,
        "--env",
        `TANDOOR_SCOPE_ID=${scope.id}`,
        ...(this.config.contextDevApiKey
          ? ["--env", "TANDOOR_CONTEXT_WEB_ENABLED=true"]
          : []),
        ...(this.config.browser ? ["--env", "TANDOOR_BROWSER_ENABLED=true"] : []),
        "--env",
        "GOG_HOME=/tandoor/workspace/.gogcli",
        "--env",
        "GOG_KEYRING_BACKEND=file",
        "--env",
        "DBUS_SESSION_BUS_ADDRESS=disabled:",
        ...(this.config.googleOAuthClientFile
          ? [
              "--env",
              "TANDOOR_GOOGLE_OAUTH_CLIENT_FILE=/run/secrets/tandoor-google-oauth-client.json",
            ]
          : []),
        ...(this.config.googleOAuthWebClientFile
          ? [
              "--env",
              "TANDOOR_GOOGLE_OAUTH_WEB_CLIENT_FILE=/run/secrets/tandoor-google-web-oauth-client.json",
            ]
          : []),
        "--env",
        `TANDOOR_GOOGLE_OAUTH_REDIRECT_URI=${this.config.googleOAuthRedirectUri}`,
        "--env",
        `TANDOOR_MCP_OAUTH_REDIRECT_URI=${this.config.mcpOAuthRedirectUri}`,
        "--env",
        "TANDOOR_WORKER_PORT=50051",
        this.config.workerImage,
      ];
      await this.podman.runDetached(runArgs);
    }

    const hostPort = await this.podman.hostPort(containerName, "50051/tcp");
    const client = createWorkerClient(`127.0.0.1:${hostPort}`, record.authToken);
    await this.waitUntilReady(client);
    return client;
  }

  private async writeSecrets(path: string, { authToken, gogKeyringPassword }: ScopeRecord): Promise<void> {
    const values = [
      `TANDOOR_WORKER_AUTH_TOKEN=${authToken}`,
      `TANDOOR_GOG_KEYRING_PASSWORD=${gogKeyringPassword}`,
      ...(this.workerMcpConfig
        ? [`TANDOOR_MCP_SERVERS_JSON_B64=${Buffer.from(this.workerMcpConfig).toString("base64")}`]
        : []),
    ];
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${values.join("\n")}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  }

  private async ensureSharedCodexCredential(sharedAuthDir: string): Promise<void> {
    if (!this.sharedAuthSeed) {
      this.sharedAuthSeed = this.seedSharedCodexCredential(sharedAuthDir);
    }
    await this.sharedAuthSeed;
  }

  private async seedSharedCodexCredential(sharedAuthDir: string): Promise<void> {
    const target = join(sharedAuthDir, "credentials.json");
    try {
      await readFile(target, "utf8");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const defaultScopesDir = join(homedir(), ".local", "share", "tandoor", "scopes");
    const sourceDirs = [...new Set([this.scopesDir, defaultScopesDir])];
    const matches: unknown[] = [];
    for (const scopesDir of sourceDirs) {
      let entries: string[];
      try {
        entries = await readdir(scopesDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      for (const entry of entries) {
        const path = join(scopesDir, entry, "auth", "credentials.json");
        try {
          const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
          if (typeof parsed !== "object" || parsed === null || !("credentials" in parsed)) continue;
          const credentials = parsed.credentials;
          if (typeof credentials !== "object" || credentials === null || Array.isArray(credentials)) continue;
          const credential = (credentials as Record<string, unknown>)["openai-codex"];
          if (
            typeof credential === "object" &&
            credential !== null &&
            "type" in credential &&
            credential.type === "oauth" &&
            "access" in credential &&
            typeof credential.access === "string" &&
            "refresh" in credential &&
            typeof credential.refresh === "string" &&
            "expires" in credential &&
            typeof credential.expires === "number"
          ) {
            matches.push(credential);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }

    if (matches.length === 0) {
      throw new Error("No existing OpenAI Codex subscription credential was found on this VPS.");
    }
    if (matches.length > 1) {
      throw new Error("Multiple OpenAI Codex credentials were found; cannot safely choose the shared subscription.");
    }

    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ version: 1, credentials: { "openai-codex": matches[0] } }, null, 2)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, target);
  }

  private async ensurePodmanSecret(name: string, sourceFile: string): Promise<void> {
    const existing = this.preparedSecrets.get(name);
    if (existing) return existing;

    const preparation = (async () => {
      try {
        await this.podman.run(["secret", "inspect", name]);
      } catch {
        await this.podman.run(["secret", "create", name, sourceFile]);
      }
    })();
    this.preparedSecrets.set(name, preparation);
    try {
      await preparation;
    } catch (error) {
      this.preparedSecrets.delete(name);
      throw error;
    }
  }

  private ensureRecord(scope: WorkerScope, slug: string): Promise<ScopeRecord> {
    const existing = this.records.get(slug);
    if (existing) return existing;
    const preparation = this.prepareRecord(scope, slug).catch((error: unknown) => {
      this.records.delete(slug);
      throw error;
    });
    this.records.set(slug, preparation);
    return preparation;
  }

  private async prepareRecord(scope: WorkerScope, slug: string): Promise<ScopeRecord> {
    await mkdir(this.metadataDir, { recursive: true, mode: 0o700 });
    const path = join(this.metadataDir, `${slug}.json`);
    const record = await this.readRecord(path) ?? {
      scope,
      authToken: randomBytes(32).toString("hex"),
      gogKeyringPassword: randomBytes(32).toString("hex"),
      credentialGeneration: randomUUID(),
    };
    record.gogKeyringPassword ||= randomBytes(32).toString("hex");
    record.credentialGeneration ||= randomUUID();
    // Both worker and voice startup must reuse the same persisted identity.
    await this.writeRecord(path, record);
    return record;
  }

  private async readRecord(path: string): Promise<ScopeRecord | undefined> {
    try {
      const value: unknown = JSON.parse(await readFile(path, "utf8"));
      if (
        typeof value === "object" &&
        value !== null &&
        "scope" in value &&
        typeof value.scope === "object" &&
        value.scope !== null &&
        "kind" in value.scope &&
        value.scope.kind !== "user"
      ) {
        // Remove the obsolete container, but leave its persistent data untouched.
        const containerName = `tandoor-${basename(path, ".json")}`;
        if (await this.podman.exists(containerName)) {
          await this.podman.run(["rm", "--force", containerName]);
        }
        return undefined;
      }
      if (
        typeof value === "object" &&
        value !== null &&
        "scope" in value &&
        "authToken" in value &&
        typeof value.authToken === "string" &&
        (!("gogKeyringPassword" in value) || typeof value.gogKeyringPassword === "string") &&
          (!("credentialGeneration" in value) || typeof value.credentialGeneration === "string") &&
        typeof value.scope === "object" &&
        value.scope !== null &&
        "kind" in value.scope &&
        "id" in value.scope &&
        value.scope.kind === "user" &&
        typeof value.scope.id === "string"
      ) {
        return {
          scope: { kind: value.scope.kind, id: value.scope.id },
          authToken: value.authToken,
          gogKeyringPassword:
            "gogKeyringPassword" in value && typeof value.gogKeyringPassword === "string"
              ? value.gogKeyringPassword
              : randomBytes(32).toString("hex"),
          credentialGeneration:
            "credentialGeneration" in value && typeof value.credentialGeneration === "string"
              ? value.credentialGeneration
              : randomUUID(),
        };
      }
      throw new Error(`Invalid worker scope record: ${path}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async writeRecord(path: string, record: ScopeRecord): Promise<void> {
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  }

  private async waitUntilReady(client: WorkerClient): Promise<void> {
    let lastError: unknown;
    const deadline = Date.now() + WORKER_STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      let response: HealthResponse | undefined;
      try {
        response = await unary(client, "health", {}, {
          timeoutMs: Math.min(1_000, deadline - Date.now()),
        });
      } catch (error) {
        lastError = error;
      }
      if (response?.ready) {
        if (response.version !== WORKER_PROTOCOL_VERSION) {
          client.close();
          throw new Error("The worker image uses an incompatible protocol. Rebuild the worker image and restart the gateway.");
        }
        return;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(250, remainingMs)));
    }
    client.close();
    throw new Error(`Worker did not become ready: ${String(lastError ?? "health check timed out")}`);
  }
}
