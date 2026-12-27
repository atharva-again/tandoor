import {
  createMcpResultSchema,
  limitMcpContent,
  McpClient,
  McpSessionExpiredError,
  mcpNamespace,
  mcpServerSummary,
  StdioTransport,
  StreamableHttpTransport,
  normalizeMcpInputSchema,
  toMcpModelContent,
  type McpTransport,
  type AuthProvider,
  type McpHttpServerConfig,
  type McpStdioServerConfig,
} from "@earendil-works/pi-mcp";
import {
  createMcpAuthProvider,
  McpOAuthAuthorizationRequiredError,
  parseWwwAuthenticate,
  type McpOAuthSettings,
} from "@earendil-works/pi-mcp/oauth";
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import type { Tool } from "@earendil-works/pi-mcp";
import type { JsonValue } from "@earendil-works/chord/json";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertMcpNamespaceAvailable,
  hostedGitHubServer,
  mcpServerDisplayName,
  parseMcpServerConfigs,
  parsePersonalMcpServer,
  type HttpMcpServerConfig,
  type ValidMcpServerConfig,
} from "@tandoor/shared/mcp-config";
import type { McpLoginIntent } from "@tandoor/shared/integration-connect";
import {
  cancelMcpOAuthLogin,
  completeMcpOAuthLogin,
  latestMcpLoginChallenge,
  logoutMcpOAuth,
  startMcpOAuthLogin,
  type McpLoginChallenge,
  type McpLoginStart,
  type McpOAuthClient,
} from "@tandoor/shared/mcp-oauth-login";
import { MCP_CLIENT_NAME, mcpClientMetadataDocuments } from "@tandoor/shared/mcp-client-metadata";
import { FileMcpOAuthStore, mcpOAuthStorePath } from "@tandoor/shared/mcp-oauth-store";
import type { WorkerConfig } from "../../config.js";
import { readPersonalMcpServers, writePersonalMcpServers } from "./personal-servers.js";

function httpOAuthClient(
  dataDir: string, name: string, config: McpHttpServerConfig, redirectUrl: string, personal: boolean,
): McpOAuthClient {
  const { authServerMetadataUrl, ...oauth } = config.oauth ?? {};
  const settings: McpOAuthSettings = {
    ...oauth,
    ...(authServerMetadataUrl ? { authServerMetadataUrl: new URL(authServerMetadataUrl) } : {}),
  };
  // A personal grant belongs to one exact OAuth setup, so a changed client or scope starts without the
  // old token, and an operator server that later takes the same name and URL cannot inherit it.
  const owner = personal ? `personal\0${name}\0${JSON.stringify(config.oauth ?? {})}` : name;
  const path = mcpOAuthStorePath(dataDir, owner, config.url);
  return {
    serverUrl: config.url, clientName: MCP_CLIENT_NAME, redirectUrl, settings, store: new FileMcpOAuthStore(path),
    clientMetadataDocuments: mcpClientMetadataDocuments(redirectUrl),
  };
}

/** A header that looks like a credential replaces OAuth, unless the entry also asks for OAuth. */
function usesOAuth(config: McpHttpServerConfig): boolean {
  return config.oauth !== undefined ||
    !Object.keys(config.headers ?? {}).some((name) => /auth|key|token|secret|cookie|password/i.test(name));
}

const MCP_STARTUP_TIMEOUT_MS = 10_000;
const MCP_STARTUP_ATTEMPTS = 2;
const DEFAULT_MCP_TOOL_TIMEOUT_SECONDS = 60;
const MAX_SERVER_SUMMARY_LENGTH = 300;
const MAX_SERVER_INSTRUCTIONS_LENGTH = 10_000;
const MCP_RECONNECT_INITIAL_DELAY_MS = 5_000;
const MCP_RECONNECT_MAX_DELAY_MS = 5 * 60_000;
/** Allows a stdio server's first `npx` run to download its package. */
const PERSONAL_STDIO_STARTUP_TIMEOUT_MS = 60_000;

interface McpRegistry {
  install(extension: Extension): void;
  uninstall(extension: Extension): void;
}

interface AddedMcpServer {
  signInRequired: boolean;
  toolCount: number;
  replaced: boolean;
  /** Puts back what was there before, for when the new server turns out to be unusable. */
  undo(): Promise<void>;
}

interface McpExtensionOptions {
  dataDir: string;
  workspaceRoot: string;
  oauthRedirectUri: string;
  github?: { server: HttpMcpServerConfig; authProvider: AuthProvider };
  recordLoginChallenge: (serverName: string, challenge: McpLoginChallenge) => void;
  onConnectionClosed?: (serverName: string, client: McpClient) => void;
}

interface McpServerSummary {
  name: string;
  personal: boolean;
  status: "connected" | "sign_in_required" | "connecting" | "unavailable" | "skipped_invalid_or_conflicting";
  target?: string;
}

type McpServerHandle = {
  name: string;
  extension: Extension;
  client?: McpClient;
  error?: unknown;
  retryable: boolean;
  close(): Promise<void>;
};

type McpDiscovery =
  | { kind: "connected"; client: McpClient; tools: Tool[] }
  | { kind: "failed"; error: unknown; stderr?: string };

/** The only record of an active server: its configuration, owner, and current connection. */
interface McpServerLifecycle {
  readonly server: ValidMcpServerConfig;
  readonly personal: boolean;
  /** Aborted on removal or shutdown, so neither waits for a slow connection attempt. */
  readonly abort: AbortController;
  generation: number;
  phase: "ready" | "transitioning" | "closed";
  needsReconcile: boolean;
  current: McpServerHandle;
  transition: Promise<void>;
  retryTimer?: ReturnType<typeof setTimeout>;
  retryAttempt: number;
  lastFailure?: string;
}

function isMcpServerClosed(lifecycle: McpServerLifecycle): boolean {
  return lifecycle.phase === "closed";
}

/**
 * Owns MCP connections and auth transitions for one worker. Per-server
 * state changes are serialized and generation-fenced; independent servers
 * remain concurrent.
 */
export class McpRuntime {
  private readonly servers = new Map<string, McpServerLifecycle>();
  private readonly challenges = new Map<string, McpLoginChallenge & { loginState?: string }>();
  private readonly options: McpExtensionOptions;
  private personalServerTransition: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(
    private readonly config: WorkerConfig,
    private readonly registry: McpRegistry,
    /** What mcp-servers.json holds, including entries skipped at startup. */
    private readonly savedServers: Map<string, unknown>,
    githubServer: HttpMcpServerConfig | undefined,
    workspaceRoot: string,
    githubAuth: AuthProvider,
  ) {
    this.options = {
      dataDir: config.dataDir,
      workspaceRoot,
      ...(githubServer ? { github: { server: githubServer, authProvider: githubAuth } } : {}),
      oauthRedirectUri: config.mcpOAuthRedirectUri,
      recordLoginChallenge: (name, request) => {
        this.challenges.set(name, latestMcpLoginChallenge(this.challenges.get(name), request));
      },
      onConnectionClosed: (name, client) => this.scheduleReconnect(name, client),
    };
  }

  static async install(
    config: WorkerConfig,
    registry: McpRegistry,
    workspaceRoot: string,
    githubAuth: AuthProvider,
  ): Promise<McpRuntime> {
    const servers = parseMcpServerConfigs(config.mcpServersJson);
    const githubServer = hostedGitHubServer(servers);
    const personalNames = new Set<string>();
    const savedServers = await readPersonalMcpServers(config.dataDir);
    for (const [name, entry] of savedServers) {
      try {
        const server = parsePersonalMcpServer(name, entry);
        assertMcpNamespaceAvailable(name, servers.keys());
        servers.set(name, server);
        personalNames.add(name);
      } catch (error) {
        // An operator can later claim a name. That must not stop this user's worker from starting.
        console.warn(`Skipping personal MCP server "${name}": ${failureMessage(error)}`);
      }
    }
    const runtime = new McpRuntime(config, registry, savedServers, githubServer, workspaceRoot, githubAuth);
    // GitHub discovery must wait for the gateway to attach the token channel.
    const initialized = await Promise.all([...servers].map(async ([name, server]) => ({
      server,
      handle: server === githubServer || (server.kind === "stdio" && personalNames.has(name))
        ? serverHandle(name, server, runtime.options, { kind: "deferred" })
        : await runtime.openServer(name, server, personalNames.has(name)),
    })));
    try {
      for (const { server, handle } of initialized) {
        const personal = personalNames.has(handle.name);
        runtime.attachServer(handle, server, personal);
        // These may take as long as an npx download; do not hold up the worker.
        if (personal && server.kind === "stdio") runtime.connectInBackground(handle.name);
      }
      return runtime;
    } catch (error) {
      await Promise.allSettled(initialized.map(({ handle }) => handle.close()));
      throw new Error("Could not install worker MCP extensions.", { cause: error });
    }
  }

  async startLogin(serverName: string, intent: McpLoginIntent): Promise<McpLoginStart> {
    return this.withServerTransition(serverName, async (generation) => {
      const client = this.workerOAuthClient(serverName);
      const request = this.challenges.get(serverName);
      const result = await startMcpOAuthLogin(client, intent, {
        // Discovery without a grant already recorded a challenge if the server needs one.
        offerWithoutGrant: false,
        request,
      });
      if (result.kind === "authorized") {
        if (request) delete request.loginState;
        await this.replaceServer(serverName, generation);
      } else if (result.kind === "redirect" && request) {
        // Bind consent to the challenge it used, even if a newer challenge arrived during the await.
        request.loginState = result.state;
      }
      return result;
    });
  }

  /** Add or replace a personal server. It is saved only once it answers, with tools or a sign-in challenge. */
  async addServer(name: string, entry: unknown, signal?: AbortSignal): Promise<AddedMcpServer> {
    return this.withPersonalServers(async () => {
      signal?.throwIfAborted();
      const server = parsePersonalMcpServer(name, entry);
      const previous = this.servers.get(name);
      const previousEntry = this.savedServers.get(name);
      if (previous && !previous.personal) {
        throw new Error(`MCP server "${name}" is configured by the Tandoor operator; use another name.`);
      }
      assertMcpNamespaceAvailable(name, [...this.servers.keys()].filter((other) => other !== name));

      // Until this connection is accepted, its challenges must not touch the server it may replace.
      let accepted = false;
      let challenge: McpLoginChallenge | undefined;
      const options: McpExtensionOptions = {
        ...this.options,
        recordLoginChallenge: (serverName, next) => {
          if (accepted) this.options.recordLoginChallenge(serverName, next);
          else challenge = latestMcpLoginChallenge(challenge, next);
        },
      };
      // Two copies of one stdio server can fight over a port or a lock file, so stop the old one first.
      const old = previous?.server;
      const restoreOld = old?.kind === "stdio" && server.kind === "stdio" ? () => this.reattachServer(name, old) : undefined;
      if (restoreOld) await this.detachServer(name);

      const discovery = await discoverServer(name, server, options, true, signal);
      const signInRequired = discovery.kind === "failed" && discovery.error instanceof McpOAuthAuthorizationRequiredError;
      if (discovery.kind === "failed" && !signInRequired) {
        restoreOld?.();
        signal?.throwIfAborted();
        const detail = [failureMessage(discovery.error), discovery.stderr].filter(Boolean).join("\n");
        throw new Error(`Could not connect to MCP server "${name}", so this configuration was not saved: ${detail}`);
      }
      const handle = serverHandle(name, server, options, discovery);
      try {
        signal?.throwIfAborted();
        await this.saveEntry(name, server.config);
      } catch (error) {
        await handle.close();
        restoreOld?.();
        throw error;
      }
      await this.detachServer(name);
      if (this.closed) {
        await handle.close();
        throw new Error("The worker is shutting down.");
      }
      accepted = true;
      if (challenge) this.challenges.set(name, challenge);
      this.attachServer(handle, server, true);
      const oldGrant = this.personalGrantStore(name, old);
      const newGrant = this.personalGrantStore(name, server);
      const replacedGrant = oldGrant?.path === newGrant?.path ? undefined : oldGrant;
      const replacedTokens = await replacedGrant?.load().catch(() => undefined);
      if (replacedGrant) await this.forgetGrant(name, replacedGrant);
      const undo = () => this.withPersonalServers(async () => {
        if (this.closed || this.servers.get(name)?.server !== server) return;
        await this.saveEntry(name, previousEntry);
        await this.detachServer(name);
        if (newGrant && newGrant.path !== oldGrant?.path) await this.forgetGrant(name, newGrant);
        if (replacedGrant && replacedTokens) await replacedGrant.save(replacedTokens);
        if (old) this.reattachServer(name, old);
      });
      return {
        undo,
        signInRequired,
        toolCount: discovery.kind === "connected" ? discovery.tools.length : 0,
        replaced: previous !== undefined,
      };
    });
  }

  /** Resolves to whether an active server was removed, rather than an entry skipped at startup. */
  async removeServer(name: string): Promise<boolean> {
    return this.withPersonalServers(async () => {
      if (!this.savedServers.has(name)) throw new Error(`"${name}" is not a personal MCP server.`);
      const entry = this.savedServers.get(name);
      await this.saveEntry(name, undefined);
      const active = this.servers.get(name)?.personal === true;
      if (active) await this.detachServer(name);
      let server: ValidMcpServerConfig | undefined;
      try {
        server = parsePersonalMcpServer(name, entry);
      } catch {
        // An entry that was never valid under this name has no grant to find.
      }
      const grant = this.personalGrantStore(name, server);
      if (grant) await this.forgetGrant(name, grant);
      return active;
    });
  }

  /** People and models use display names; server keys are case-sensitive. */
  resolveServerName(name: string): string {
    if (this.servers.has(name)) return name;
    const wanted = name.trim().toLowerCase();
    const keys = [...this.servers.keys()];
    return keys.find((key) => key.toLowerCase() === wanted) ??
      keys.find((key) => mcpServerDisplayName(key).toLowerCase() === wanted) ?? wanted;
  }

  /** Omits headers, environment, arguments, URL paths, and query strings, which can hold credentials. */
  listServers(): McpServerSummary[] {
    const active = [...this.servers].map(([name, { server, personal, current }]): McpServerSummary => ({
      name,
      personal,
      status: connectionStatus(current),
      target: server.kind === "http" ? new URL(server.config.url).origin : server.config.command,
    }));
    const skipped = [...this.savedServers.keys()].filter((name) => !this.servers.get(name)?.personal)
      .map((name): McpServerSummary => ({ name, personal: true, status: "skipped_invalid_or_conflicting" }));
    return [...active, ...skipped];
  }

  private activeServer(name: string): McpServerLifecycle {
    const lifecycle = this.servers.get(name);
    if (!lifecycle) throw new Error(`MCP server "${name}" is not configured.`);
    return lifecycle;
  }

  private personalGrantStore(name: string, server: ValidMcpServerConfig | undefined): FileMcpOAuthStore | undefined {
    if (server?.kind !== "http" || !usesOAuth(server.config)) return undefined;
    return httpOAuthClient(this.config.dataDir, name, server.config, this.config.mcpOAuthRedirectUri, true).store;
  }

  /** The server change is already saved, so cleanup must not report it as failed. */
  private async forgetGrant(name: string, store: FileMcpOAuthStore): Promise<void> {
    try {
      await store.delete();
    } catch {
      console.warn(`Could not delete saved sign-in data for MCP server "${name}".`);
    }
  }

  /** Writes the file first, so a failed write leaves the server as it was. `undefined` removes the entry. */
  private async saveEntry(name: string, entry: unknown): Promise<void> {
    const next = new Map(this.savedServers);
    if (entry === undefined) next.delete(name);
    else next.set(name, entry);
    await writePersonalMcpServers(this.config.dataDir, next);
    if (entry === undefined) this.savedServers.delete(name);
    else this.savedServers.set(name, entry);
  }

  private reattachServer(name: string, server: ValidMcpServerConfig): void {
    if (this.closed) return;
    this.attachServer(serverHandle(name, server, this.options, { kind: "deferred" }), server, true);
    this.connectInBackground(name);
  }

  private connectInBackground(name: string): void {
    void this.withServerTransition(name, (generation) => this.replaceServer(name, generation)).catch((error) => {
      if (!this.closed) console.warn(`Could not connect MCP server "${name}": ${failureMessage(error)}`);
    });
  }

  private async withPersonalServers<T>(action: () => Promise<T>): Promise<T> {
    const result = this.personalServerTransition.then(action);
    this.personalServerTransition = result.then(() => undefined, () => undefined);
    return result;
  }

  private attachServer(handle: McpServerHandle, server: ValidMcpServerConfig, personal: boolean): void {
    this.registry.install(handle.extension);
    this.servers.set(handle.name, {
      server,
      personal,
      abort: new AbortController(),
      generation: 0,
      phase: "ready",
      needsReconcile: false,
      current: handle,
      transition: Promise.resolve(),
      retryAttempt: 0,
    });
    if (handle.error !== undefined) this.logFailure(handle.name, handle.error);
    if (handle.retryable && handle.client?.connectionState !== "connected") {
      this.scheduleReconnect(handle.name, handle.client);
    }
  }

  private async detachServer(name: string): Promise<void> {
    const lifecycle = this.servers.get(name);
    if (!lifecycle) return;
    lifecycle.generation++;
    lifecycle.phase = "closed";
    lifecycle.abort.abort();
    if (lifecycle.retryTimer) clearTimeout(lifecycle.retryTimer);
    // An in-flight transition must see the closed lifecycle before the name can be reused.
    await lifecycle.transition;
    this.registry.uninstall(lifecycle.current.extension);
    this.servers.delete(name);
    this.challenges.delete(name);
    await lifecycle.current.close();
  }

  async completeLogin(
    serverName: string,
    state: string,
    code: string,
    iss?: string,
  ): Promise<void> {
    await this.withServerTransition(serverName, async (generation) => {
      await completeMcpOAuthLogin(
        this.workerOAuthClient(serverName),
        { state, code, ...(iss ? { iss } : {}) },
      );
      if (this.challenges.get(serverName)?.loginState === state) this.challenges.delete(serverName);
      await this.replaceServer(serverName, generation);
    });
  }

  async cancelLogin(serverName: string, state: string): Promise<boolean> {
    return this.withServerTransition(serverName, async () => {
      const cancelled = await cancelMcpOAuthLogin(this.workerOAuthClient(serverName).store, state);
      const request = this.challenges.get(serverName);
      if (cancelled && request) delete request.loginState;
      return cancelled;
    });
  }

  async logout(serverName: string): Promise<{ wasConnected: boolean; cancelledLogin: boolean }> {
    return this.withServerTransition(serverName, async (generation) => {
      const result = await logoutMcpOAuth(this.workerOAuthClient(serverName).store);
      this.challenges.delete(serverName);
      await this.replaceServer(serverName, generation);
      return result;
    });
  }

  async reloadGitHub(): Promise<void> {
    if (!this.options.github) return;
    await this.withServerTransition("github", (generation) => this.replaceServer("github", generation));
  }

  async close(): Promise<void> {
    this.closed = true;
    const servers = [...this.servers.values()];
    for (const server of servers) {
      server.generation++;
      server.phase = "closed";
      server.abort.abort();
      if (server.retryTimer) clearTimeout(server.retryTimer);
    }
    await Promise.allSettled(servers.map((server) => server.transition));
    await Promise.allSettled(servers.map((server) => server.current.close()));
    this.servers.clear();
  }

  private scheduleReconnect(serverName: string, expectedClient?: McpClient): void {
    const lifecycle = this.servers.get(serverName);
    if (!lifecycle || isMcpServerClosed(lifecycle) || lifecycle.retryTimer) return;
    if (expectedClient && lifecycle.current.client !== expectedClient) return;
    if (!expectedClient && lifecycle.current.client) return;

    lifecycle.retryTimer = setTimeout(() => {
      delete lifecycle.retryTimer;
      void this.withServerTransition(serverName, async (generation) => {
        if (
          isMcpServerClosed(lifecycle) ||
          (expectedClient
            ? lifecycle.current.client !== expectedClient
            : lifecycle.current.client !== undefined)
        ) return;
        await this.replaceServer(serverName, generation);
      }).catch((error) => {
        console.warn(`Could not reconnect MCP server "${serverName}": ${failureMessage(error)}`);
      });
    }, Math.min(
      MCP_RECONNECT_INITIAL_DELAY_MS * 2 ** lifecycle.retryAttempt++,
      MCP_RECONNECT_MAX_DELAY_MS,
    ));
    lifecycle.retryTimer.unref?.();
  }

  private workerOAuthClient(name: string): McpOAuthClient {
    const { server, personal } = this.activeServer(name);
    if (server.kind !== "http") {
      throw new Error(`MCP server "${name}" is not a configured Streamable HTTP server.`);
    }
    if (server === this.options.github?.server) throw new Error("GitHub sign-in is managed by the gateway.");
    if (!usesOAuth(server.config)) throw new Error(`MCP server "${name}" uses its saved headers, not sign-in.`);
    return httpOAuthClient(this.config.dataDir, name, server.config, this.config.mcpOAuthRedirectUri, personal);
  }

  private async withServerTransition<T>(
    serverName: string,
    action: (generation: number) => Promise<T>,
  ): Promise<T> {
    const lifecycle = this.activeServer(serverName);
    if (lifecycle.phase === "closed") {
      throw new Error(`MCP server "${serverName}" is not available.`);
    }
    const generation = ++lifecycle.generation;
    lifecycle.phase = "transitioning";
    const previous = lifecycle.transition;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    lifecycle.transition = current;
    await previous;
    try {
      if (isMcpServerClosed(lifecycle)) {
        throw new Error(`MCP server "${serverName}" is shutting down.`);
      }
      if (lifecycle.needsReconcile) await this.replaceServer(serverName, generation);
      return await action(generation);
    } finally {
      if (lifecycle.generation === generation && !isMcpServerClosed(lifecycle)) {
        lifecycle.phase = "ready";
      }
      release();
      if (lifecycle.transition === current) lifecycle.transition = Promise.resolve();
    }
  }

  private async replaceServer(serverName: string, generation: number): Promise<void> {
    const lifecycle = this.activeServer(serverName);
    const next = await this.openServer(serverName, lifecycle.server, lifecycle.personal, lifecycle.abort.signal);
    if (isMcpServerClosed(lifecycle)) {
      await next.close();
      return;
    }
    if (lifecycle.generation !== generation) {
      lifecycle.needsReconcile = true;
      await next.close();
      return;
    }
    try {
      this.registry.install(next.extension);
    } catch (error) {
      await next.close();
      throw new Error(`Could not replace the MCP extension for "${serverName}".`, { cause: error });
    }
    const previous = lifecycle.current;
    if (lifecycle.retryTimer) {
      clearTimeout(lifecycle.retryTimer);
      delete lifecycle.retryTimer;
    }
    lifecycle.current = next;
    lifecycle.needsReconcile = false;
    if (next.client?.connectionState === "connected") {
      lifecycle.retryAttempt = 0;
      delete lifecycle.lastFailure;
    } else if (next.error !== undefined) {
      this.logFailure(serverName, next.error);
    }
    await previous.close();
    if (next.retryable && next.client?.connectionState !== "connected") {
      this.scheduleReconnect(serverName, next.client);
    }
  }

  private async openServer(
    name: string, server: ValidMcpServerConfig, personal: boolean, signal?: AbortSignal,
  ): Promise<McpServerHandle> {
    return serverHandle(name, server, this.options, await discoverServer(name, server, this.options, personal, signal));
  }

  private logFailure(serverName: string, error: unknown): void {
    const lifecycle = this.servers.get(serverName);
    const message = failureMessage(error);
    if (!lifecycle || lifecycle.lastFailure === message) return;
    lifecycle.lastFailure = message;
    // Not the error object: a spawn error carries every argument, which may include credentials.
    console.warn(`MCP server "${serverName}" is unavailable; continuing without its tools: ${message}`);
  }
}

function serverHandle(
  name: string,
  server: ValidMcpServerConfig,
  options: McpExtensionOptions,
  discovery: McpDiscovery | { kind: "deferred" },
): McpServerHandle {
  const client = discovery.kind === "connected" ? discovery.client : undefined;
  if (client) client.onClose(() => options.onConnectionClosed?.(name, client));
  const summary = mcpServerSummary(server.config.description, client?.instructions).slice(0, MAX_SERVER_SUMMARY_LENGTH);
  const names = new Set<string>();
  const tools = discovery.kind === "connected"
    ? discovery.tools.flatMap((mcpTool) => {
        const toolName = stableToolName(name, mcpTool.name);
        if (names.has(toolName)) {
          console.warn(`MCP server "${name}" returned an indistinguishable tool "${mcpTool.name}"; skipping it.`);
          return [];
        }
        names.add(toolName);
        return [
          createTool(
            discovery.client,
            name,
            mcpTool,
            toolName,
            server.config.timeout ?? DEFAULT_MCP_TOOL_TIMEOUT_SECONDS,
            options.workspaceRoot,
            options.onConnectionClosed,
          ),
        ];
      })
    : [];

  return {
    name,
    ...(client ? { client } : {}),
    ...(discovery.kind === "failed" ? { error: discovery.error } : {}),
    retryable: discovery.kind === "connected" ||
      (discovery.kind === "failed" && !(discovery.error instanceof McpOAuthAuthorizationRequiredError)),
    extension: defineExtension({
      name: `tandoor-mcp-${name}`,
      namespace: {
        name: mcpNamespace(name),
        // The description is in every prompt; scripts read the full instructions on demand.
        description: [`Tools provided by MCP server "${name}".`, summary].filter(Boolean).join(" "),
        instructions: [
          "Use these tools through codemode. Server tools are not directly exposed to the model.",
          client?.instructions?.trim().slice(0, MAX_SERVER_INSTRUCTIONS_LENGTH),
        ].filter(Boolean).join("\n\n"),
      },
      tools,
    }),
    close: async () => {
      await client?.close();
    },
  };
}

function connectionStatus({ client, error }: McpServerHandle): McpServerSummary["status"] {
  if (client?.connectionState === "connected") return "connected";
  if (error instanceof McpOAuthAuthorizationRequiredError) return "sign_in_required";
  // A deferred server has neither a client nor an error until its first attempt finishes.
  return client || error !== undefined ? "unavailable" : "connecting";
}

function failureMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
  return `${error.name}: ${error.message}${cause}`;
}

async function discoverServer(
  name: string,
  server: ValidMcpServerConfig,
  options: McpExtensionOptions,
  personal: boolean,
  signal?: AbortSignal,
): Promise<McpDiscovery> {
  const slowStart = personal && server.kind === "stdio";
  const attempts = slowStart ? 1 : MCP_STARTUP_ATTEMPTS;
  const deadline = Date.now() + (slowStart ? PERSONAL_STDIO_STARTUP_TIMEOUT_MS : MCP_STARTUP_TIMEOUT_MS);
  let lastError: unknown;
  let stderr = "";

  for (let attempt = 0; attempt < attempts; attempt++) {
    const remainingAttempts = attempts - attempt;
    const attemptTimeoutMs = Math.floor(
      Math.max(0, deadline - Date.now()) / remainingAttempts,
    );
    if (attemptTimeoutMs <= 0) break;

    const client = new McpClient({
      name: "tandoor",
      version: "1.0.0",
      // The configured timeout is for tool calls, which pass it themselves; it must not cut startup short.
      requestTimeoutMs: attemptTimeoutMs,
    });
    if (signal?.aborted) return { kind: "failed", error: signal.reason };
    const transport = createTransport(name, server, options, personal);
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const discovery = (async () => {
      await client.connect(transport);
      return client.listTools({ signal: controller.signal, timeoutMs: attemptTimeoutMs });
    })();

    try {
      const mcpTools = await Promise.race([
        discovery,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            const error = new Error(`MCP server "${name}" startup timed out.`);
            controller.abort(error);
            reject(error);
          }, attemptTimeoutMs);
          onAbort = () => reject(signal?.reason);
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      return { kind: "connected", client, tools: mcpTools };
    } catch (error) {
      lastError = error;
      // Kept apart from the error: it may hold credentials, so it must not reach the worker log.
      stderr = transport instanceof StdioTransport ? transport.stderr.trim().slice(-500) : "";
      controller.abort(error);
      // Wait for both initialization/listing and transport shutdown. McpClient.close()
      // may return early when connect() is already closing the same transport.
      const closing = client.close().catch(() => undefined);
      await Promise.all([discovery.catch(() => undefined), closing]);
      if (Date.now() >= deadline) break;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  return {
    kind: "failed",
    error: lastError ?? new Error(`MCP server "${name}" did not connect before the startup deadline.`),
    ...(stderr ? { stderr } : {}),
  };
}

function stableToolName(server: string, tool: string): string {
  const identity = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 12);
  const readable = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");
  return `${readable.slice(0, 64 - identity.length - 1)}_${identity}`;
}

function createTransport(
  name: string,
  server: ValidMcpServerConfig,
  options: McpExtensionOptions,
  personal: boolean,
): McpTransport {
  if (server.kind === "stdio") {
    const config: McpStdioServerConfig = server.config;
    return new StdioTransport({
      command: config.command,
      ...(config.args ? { args: config.args } : {}),
      // Operator commands may be relative to the worker image.
      ...(config.cwd ?? personal ? { cwd: config.cwd ?? options.workspaceRoot } : {}),
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        // The worker's root filesystem is read-only; npx needs a writable, persistent cache.
        HOME: options.workspaceRoot,
        ...config.env,
      },
      inheritEnv: false,
    });
  }
  const config = server.config;
  if (server === options.github?.server) {
    return new StreamableHttpTransport({ url: config.url, authProvider: options.github.authProvider });
  }
  const { url, headers } = config;
  if (!usesOAuth(config)) return new StreamableHttpTransport({ url, ...(headers ? { headers } : {}) });
  const oauth = httpOAuthClient(options.dataDir, name, config, options.oauthRedirectUri, personal);
  const authProvider = createMcpAuthProvider({
    ...oauth,
    settings: () => oauth.settings,
    onChallenge: () => {},
  });
  const refresh = authProvider.onUnauthorized?.bind(authProvider);
  if (refresh) {
    authProvider.onUnauthorized = async (context) => {
      try {
        await refresh(context);
      } catch (error) {
        // The transport must try to recover before its challenge can justify sign-in.
        if (error instanceof McpOAuthAuthorizationRequiredError) {
          options.recordLoginChallenge(name, {
            rejectedToken: context.token,
            challenge: parseWwwAuthenticate(context.response.headers.get("www-authenticate")),
          });
        }
        throw error;
      }
    };
  }
  return new StreamableHttpTransport({ url, ...(headers ? { headers } : {}), authProvider });
}

function createTool(
  client: McpClient,
  server: string,
  mcpTool: Tool,
  name: string,
  timeoutSeconds: number,
  workspaceRoot: string,
  onConnectionClosed?: (serverName: string, client: McpClient) => void,
) {
  const outputSchema = createMcpResultSchema(mcpTool.outputSchema);
  return defineTool({
    name,
    description: `[MCP ${server}] ${mcpTool.description ?? mcpTool.title ?? mcpTool.name}`,
    parameters: normalizeMcpInputSchema(mcpTool.inputSchema),
    structuredOutputSchema: outputSchema,
    callers: ["tools"],
    replay: "unsafe",
    async execute(args, _api, context) {
      let result;
      try {
        result = await client.callTool(mcpTool.name, args as Record<string, unknown>, {
          timeoutMs: timeoutSeconds * 1000,
          ...(context.abortSignal ? { signal: context.abortSignal } : {}),
        });
      } catch (error) {
        if (error instanceof McpSessionExpiredError) onConnectionClosed?.(server, client);
        throw error;
      }
      const structuredOutput = {
        content: result.content,
        ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
        ...(result.isError === undefined ? {} : { isError: result.isError }),
      } as unknown as JsonValue;
      return {
        output: (await limitMcpContent(
          await toMcpModelContent(server, result),
          (data, extension) => saveMcpOutput(data, extension, workspaceRoot),
        )).content,
        structuredOutput,
        isError: result.isError === true,
      };
    },
  });
}

async function saveMcpOutput(
  data: string | Uint8Array,
  extension: string,
  workspaceRoot: string,
): Promise<string> {
  const directory = join(workspaceRoot, "mcp-outputs");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filename = `${randomUUID()}${extension}`;
  await writeFile(join(directory, filename), data, { flag: "wx", mode: 0o600 });
  return `mcp-outputs/${filename}`;
}
