import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { lock } from "proper-lockfile";
import type { McpOAuthServerStore, McpOAuthState, McpSignInRedirect, OAuthClientInformationFull } from "@earendil-works/pi-mcp/oauth";

const heldRefreshLocks = new AsyncLocalStorage<ReadonlySet<string>>();

export interface PendingMcpAuthorization {
  authorization: McpSignInRedirect;
  expiresAt: number;
}

export class FileMcpOAuthStore implements McpOAuthServerStore {
  private readonly pendingPath: string;
  private readonly lockPath: string;
  private readonly signInLockPath: string;

  constructor(
    readonly path: string,
    private readonly configuredClient?: { serverUrl: string; information: OAuthClientInformationFull },
  ) {
    this.pendingPath = `${path}.pending`;
    this.lockPath = `${path}.lock`;
    this.signInLockPath = `${path}.signin.lock`;
  }

  async load(): Promise<McpOAuthState | undefined> {
    const state = await this.read<McpOAuthState>(this.path);
    if (!this.configuredClient) return state;
    const { serverUrl, information } = this.configuredClient;
    return { ...(state?.serverUrl === serverUrl ? state : { serverUrl }), clientInformation: information };
  }

  save(state: McpOAuthState): Promise<void> {
    if (!this.configuredClient) return this.write(this.path, state);
    // The deployment's OAuth client secret must not be copied into per-user OAuth state.
    const { clientInformation: _clientInformation, ...userState } = state;
    return this.write(this.path, userState);
  }

  /** Waits for a sign-in or token refresh in progress, which would otherwise save its tokens afterwards. */
  async delete(): Promise<void> {
    await this.withSignInLock(() => this.withRefreshLock(async () => {
      await Promise.all([rm(this.path, { force: true }), this.clearPending()]);
    }));
  }

  async withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    const held = heldRefreshLocks.getStore();
    if (held?.has(this.lockPath)) return fn();
    const next = new Set(held);
    next.add(this.lockPath);
    return this.withFileLock(this.lockPath, () => heldRefreshLocks.run(next, fn));
  }

  async withSignInLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.withFileLock(this.signInLockPath, fn);
  }

  async savePending(pending: PendingMcpAuthorization): Promise<void> {
    await this.write(this.pendingPath, pending);
  }

  async readPending(): Promise<PendingMcpAuthorization | undefined> {
    return this.read<PendingMcpAuthorization>(this.pendingPath);
  }

  async clearPending(): Promise<void> {
    await rm(this.pendingPath, { force: true });
  }

  private async read<T>(path: string): Promise<T | undefined> {
    try {
      return JSON.parse(await readFile(path, "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      // JSON parse errors may quote the credential file.
      if (error instanceof SyntaxError) throw new Error("Saved MCP sign-in data is invalid.");
      throw error;
    }
  }

  private async write(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  }

  private async withFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await writeFile(path, "", { flag: "a", mode: 0o600 });
    const release = await lock(path, {
      realpath: false,
      stale: 120_000,
      update: 10_000,
      retries: { retries: 120, minTimeout: 100, maxTimeout: 1_000 },
    });
    try {
      return await fn();
    } finally {
      await release();
    }
  }
}

export function mcpOAuthStorePath(dataDir: string, serverName: string, serverUrl: string): string {
  const key = createHash("sha256").update(`${serverName}\0${serverUrl}`).digest("hex");
  return join(dataDir, "mcp-auth", `${key}.json`);
}
