import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, readdir, rm, writeFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { basename, join } from "node:path";
import { FIXED_THINKING_LEVEL, type TandoorConfig } from "../../shared/src/config.js";
import { createWorkerClient, WORKER_PROTOCOL_VERSION, type HealthResponse, type WorkerClient } from "../../shared/src/grpc.js";
import { scopeSlug, type WorkerScope } from "../../shared/src/scope.js";
import { unary } from "./worker-client.js";

const execFileAsync = promisify(execFile);
const WORKER_STARTUP_TIMEOUT_MS = 30_000;
const STT_STARTUP_TIMEOUT_MS = 10 * 60_000;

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
  private readonly metadataDir: string;
  private readonly sttIdentityDir: string;
  private readonly sttDataDir: string;
  private readonly scopesDir: string;
  private readonly sttContainerName: string;
  private sttStarting: Promise<void> | undefined;
  private sharedAuthSeed?: Promise<void>;
  private closed = false;

  constructor(private readonly config: TandoorConfig) {
    this.metadataDir = join(config.dataDir, "gateway", "scopes");
    this.scopesDir = join(config.dataDir, "scopes");
    const instance = config.workerContainerPrefix.replace(/[^A-Za-z0-9_.-]/g, "-");
    this.sttIdentityDir = join(config.dataDir, "gateway", `${instance}-stt-identities`);
    this.sttDataDir = join(config.dataDir, "gateway", `${instance}-stt-data`);
    this.sttContainerName = `${instance}-stt`;
  }

  async startKnownWorkers(onWorker: (scope: WorkerScope, worker: WorkerClient) => void): Promise<void> {
    await mkdir(this.metadataDir, { recursive: true, mode: 0o700 });
    await this.pruneSttIdentities();
    const files = (await readdir(this.metadataDir)).filter((name) => name.endsWith(".json"));
    await Promise.all(files.map(async (file) => {
      if (this.closed) return;
      try {
        const record = await this.readRecord(join(this.metadataDir, file));
        if (!record || !this.config.allowedUserIds.has(record.scope.id)) return;
        const worker = await this.get(record.scope);
        if (!this.closed) onWorker(record.scope, worker);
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

  async getSttConnection(scope: WorkerScope): Promise<{ url: string; token: string }> {
    await this.get(scope);
    await this.ensureSttService();
    const record = await this.readRecord(join(this.metadataDir, `${scopeSlug(scope)}.json`));
    if (!record) throw new Error("The worker identity is unavailable for voice transcription.");
    const port = await this.getHostPort(this.sttContainerName, "8000/tcp");
    return { url: `http://127.0.0.1:${port}`, token: record.authToken };
  }

  closeClients(): void {
    this.closed = true;
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }

  private async startWorker(scope: WorkerScope, slug: string): Promise<WorkerClient> {
    await mkdir(this.metadataDir, { recursive: true, mode: 0o700 });
    const metadataPath = join(this.metadataDir, `${slug}.json`);
    const existingRecord = await this.readRecord(metadataPath);
    const webOAuthClientHash = this.config.googleOAuthWebClientFile
      ? createHash("sha256")
          .update(await readFile(this.config.googleOAuthWebClientFile))
          .digest("hex")
      : "";
    const webOAuthSecretName = webOAuthClientHash
      ? `tandoor-google-web-oauth-${webOAuthClientHash.slice(0, 20)}`
      : undefined;
    const record = existingRecord ?? {
      scope,
      authToken: randomBytes(32).toString("hex"),
      gogKeyringPassword: randomBytes(32).toString("hex"),
      credentialGeneration: randomUUID(),
    };
    record.gogKeyringPassword ||= randomBytes(32).toString("hex");
    record.credentialGeneration ||= randomUUID();

    // Persist the worker identity before creating or updating anything outside
    // the gateway. Retries must reuse these credentials if startup is interrupted.
    await this.writeRecord(metadataPath, record);
    await this.writeSttIdentity(slug, record.authToken);
    // Voice transcription is optional: a missing STT image must not prevent
    // ordinary worker startup or text messages.
    void this.ensureSttService().catch((error) => {
      console.warn("Could not start the voice transcription service:", error);
    });
    const workerConfigHash = createHash("sha256")
      .update(
        JSON.stringify([
          scope,
          this.config.modelProvider,
          this.config.modelId,
          FIXED_THINKING_LEVEL,
          "shared-openai-auth-v1",
          Boolean(this.config.contextDevApiKey),
          this.config.mcpServersJson ?? "",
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
    await this.writeSecrets(
      secretsPath,
      record.authToken,
      record.gogKeyringPassword,
      this.config.mcpServersJson,
    );

    const containerName = `${this.config.workerContainerPrefix}-${slug}`;
    const exists = await this.containerExists(containerName);
    const running = exists && (await this.containerRunning(containerName));
    const containerIsCurrent = running &&
      await this.containerMatchesConfiguration(containerName, workerConfigHash);
    if (!containerIsCurrent) {
      if (webOAuthSecretName && this.config.googleOAuthWebClientFile) {
        await this.ensurePodmanSecret(webOAuthSecretName, this.config.googleOAuthWebClientFile);
      }
      if (exists) {
        await this.podman(["rm", "--force", containerName]);
        if (await this.containerExists(containerName)) {
          throw new Error(`Podman did not remove the outdated worker ${containerName}.`);
        }
      }
      const runArgs = [
        "run",
        "--detach",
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
      await this.podman(runArgs);
    }

    const hostPort = await this.getHostPort(containerName);
    const client = createWorkerClient(`127.0.0.1:${hostPort}`, record.authToken);
    await this.waitUntilReady(client);
    return client;
  }

  private async writeSecrets(
    path: string,
    authToken: string,
    gogKeyringPassword: string,
    mcpServersJson?: string,
  ): Promise<void> {
    const values = [
      `TANDOOR_WORKER_AUTH_TOKEN=${authToken}`,
      `TANDOOR_GOG_KEYRING_PASSWORD=${gogKeyringPassword}`,
      ...(mcpServersJson
        ? [`TANDOOR_MCP_SERVERS_JSON_B64=${Buffer.from(mcpServersJson).toString("base64")}`]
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
        await this.podman(["secret", "inspect", name]);
      } catch {
        await this.podman(["secret", "create", name, sourceFile]);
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

  private async ensureSttService(): Promise<void> {
    if (this.sttStarting) return this.sttStarting;
    const starting = this.startSttService();
    this.sttStarting = starting;
    try {
      await starting;
    } finally {
      if (this.sttStarting === starting) this.sttStarting = undefined;
    }
  }

  private async startSttService(): Promise<void> {
    await mkdir(this.metadataDir, { recursive: true, mode: 0o700 });
    await mkdir(this.sttDataDir, { recursive: true, mode: 0o700 });
    await mkdir(this.sttIdentityDir, { recursive: true, mode: 0o700 });
    const sttImage = this.config.workerImage.replace(
      /tandoor-worker(?=[:/]|$)/,
      "tandoor-stt",
    );
    if (sttImage === this.config.workerImage) {
      throw new Error("TANDOOR_WORKER_IMAGE must include 'tandoor-worker' to derive the STT image name.");
    }
    const configHash = createHash("sha256")
      .update(JSON.stringify([sttImage, this.sttIdentityDir, this.sttDataDir, "cpu=2", "memory=2g"]))
      .digest("hex");
    const exists = await this.containerExists(this.sttContainerName);
    const running = exists && await this.containerRunning(this.sttContainerName);
    const current = running && await this.containerMatchesConfiguration(
      this.sttContainerName,
      configHash,
      sttImage,
    );
    if (!current) {
      if (exists) {
        await this.podman(["rm", "--force", this.sttContainerName]);
        if (await this.containerExists(this.sttContainerName)) {
          throw new Error(`Podman did not remove the outdated STT service ${this.sttContainerName}.`);
        }
      }
      await this.podman([
        "run",
        "--detach",
        "--name",
        this.sttContainerName,
        "--label",
        `io.tandoor.config-hash=${configHash}`,
        "--restart=unless-stopped",
        "--publish",
        "127.0.0.1::8000/tcp",
        "--volume",
        `${this.sttIdentityDir}:/tandoor/identities:ro,z`,
        "--volume",
        `${this.sttDataDir}:/tandoor/stt-data:Z`,
        "--userns=keep-id:uid=1000,gid=1000",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=256m",
        "--cap-drop=all",
        "--security-opt=no-new-privileges",
        "--pids-limit=128",
        "--memory=2g",
        "--cpus=2",
        "--cpu-shares=512",
        "--env",
        "TANDOOR_STT_PORT=8000",
        "--env",
        "TANDOOR_STT_DATABASE=/tandoor/stt-data/jobs.sqlite3",
        sttImage,
      ]);
    }
    await this.waitUntilSttReady(this.sttContainerName);
  }

  private async writeSttIdentity(workerKey: string, token: string): Promise<void> {
    await mkdir(this.sttIdentityDir, { recursive: true, mode: 0o700 });
    const path = join(this.sttIdentityDir, `${workerKey}.json`);
    const temporary = `${path}.${process.pid}.tmp`;
    const identity = {
      tokenHash: createHash("sha256").update(token).digest("hex"),
      workerKey,
    };
    await writeFile(temporary, `${JSON.stringify(identity)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  }

  private async pruneSttIdentities(): Promise<void> {
    await mkdir(this.sttIdentityDir, { recursive: true, mode: 0o700 });
    const allowed = new Set(
      [...this.config.allowedUserIds].map((id) => scopeSlug({ kind: "user", id })),
    );
    const files = await readdir(this.sttIdentityDir);
    await Promise.all(files
      .filter((name) => name.endsWith(".json") && !allowed.has(name.slice(0, -5)))
      .map((name) => rm(join(this.sttIdentityDir, name), { force: true })));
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
        if (await this.containerExists(containerName)) {
          await this.podman(["rm", "--force", containerName]);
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

  private async containerExists(name: string): Promise<boolean> {
    try {
      await this.podman(["container", "exists", name]);
      return true;
    } catch {
      return false;
    }
  }

  private async containerRunning(name: string): Promise<boolean> {
    try {
      const result = await this.podman(["inspect", "--format", "{{.State.Running}}", name]);
      return result.trim() === "true";
    } catch {
      return false;
    }
  }

  private async containerMatchesConfiguration(
    name: string,
    configHash: string,
    image = this.config.workerImage,
  ): Promise<boolean> {
    const [containerImage, configuredImage, containerConfigHash] = await Promise.all([
      this.podman(["inspect", "--format", "{{.Image}}", name]),
      this.podman(["image", "inspect", "--format", "{{.Id}}", image]),
      this.podman([
        "inspect",
        "--format",
        '{{ index .Config.Labels "io.tandoor.config-hash" }}',
        name,
      ]),
    ]);
    return containerImage.trim() === configuredImage.trim() &&
      containerConfigHash.trim() === configHash;
  }

  private async getHostPort(name: string, containerPort = "50051/tcp"): Promise<number> {
    const result = await this.podman(["port", name, containerPort]);
    const match = result.match(/127\.0\.0\.1:(\d+)/);
    if (!match) throw new Error(`Podman did not publish ${name}:${containerPort} on host loopback.`);
    return Number(match[1]);
  }

  private async waitUntilSttReady(name: string): Promise<void> {
    const hostPort = await this.getHostPort(name, "8000/tcp");
    const deadline = Date.now() + STT_STARTUP_TIMEOUT_MS;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${hostPort}/health`, {
          signal: AbortSignal.timeout(1_000),
        });
        if (response.ok) {
          const body: unknown = await response.json();
          if (typeof body === "object" && body !== null) {
            if ("ready" in body && body.ready === true) return;
            if ("failed" in body && body.failed === true) {
              throw new Error("The Shruti model could not be initialized.");
            }
          }
        }
      } catch (error) {
        if (error instanceof Error && error.message === "The Shruti model could not be initialized.") throw error;
        lastError = error;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(500, remainingMs)));
    }
    throw new Error(`STT service did not become ready: ${String(lastError ?? "health check timed out")}`);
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

  private async podman(args: string[]): Promise<string> {
    const result = await execFileAsync(this.config.podman, args, {
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return result.stdout;
  }
}
