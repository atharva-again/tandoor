import {
  createMcpResultSchema,
  limitMcpContent,
  McpClient,
  McpSessionExpiredError,
  mcpNamespace,
  StdioTransport,
  StreamableHttpTransport,
  normalizeMcpInputSchema,
  toMcpModelContent,
  type McpTransport,
  type McpHttpServerConfig,
  type McpStdioServerConfig,
} from "@earendil-works/pi-mcp";
import { createMcpAuthProvider } from "@earendil-works/pi-mcp/oauth";
import {
  completeMcpSignIn,
  McpOAuthAuthorizationRequiredError,
  startMcpSignIn,
  type McpOAuthSettings,
  type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import type { Tool } from "@earendil-works/pi-mcp";
import type { JsonValue } from "@earendil-works/chord/json";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseMcpServerConfigs } from "../../shared/src/mcp-config.js";
import type { ValidMcpServerConfig } from "../../shared/src/mcp-config.js";
import { FileMcpOAuthStore, mcpOAuthStorePath } from "./mcp-oauth-store.js";
import type { WorkerConfig } from "./config.js";

export async function startMcpOAuthLogin(
  config: WorkerConfig,
  serverName: string,
  server: Extract<ValidMcpServerConfig, { kind: "http" }>,
  challenge?: OAuthChallenge,
): Promise<{ authorizationUrl?: string; state?: string; alreadyAuthorized: boolean }> {
  const oauth = server.config.oauth ?? {};
  const store = new FileMcpOAuthStore(mcpOAuthStorePath(config.dataDir, serverName, server.config.url));
  return store.withSignInLock(() =>
    // Serialize all credential and PKCE mutations with refreshes. The store's
    // refresh lock is reentrant within this async operation because startMcpSignIn
    // also uses it for its initial refresh attempt.
    store.withRefreshLock(async () => {
      // Callback routing lives in the gateway's memory. A pending flow can therefore
      // become unreachable after a gateway restart; a new attempt supersedes it.
      await store.clearPending();
      const result = await startMcpSignIn({
        serverUrl: server.config.url,
        store,
        settings: oauthSettings(oauth),
        clientName: "Tandoor",
        redirectUrl: config.mcpOAuthRedirectUri,
        ...(challenge ? { challenge } : {}),
      });
      if (result.kind === "authorized") {
        return { alreadyAuthorized: true };
      }
      await store.savePending({ authorization: result, expiresAt: Date.now() + 9 * 60_000 });
      return {
        authorizationUrl: result.authorizationUrl,
        state: result.state,
        alreadyAuthorized: false,
      };
    }),
  );
}

export async function completeMcpOAuthLogin(
  config: WorkerConfig,
  serverName: string,
  server: Extract<ValidMcpServerConfig, { kind: "http" }>,
  response: { state: string; code: string; iss?: string },
): Promise<void> {
  const oauth = server.config.oauth ?? {};
  const store = new FileMcpOAuthStore(mcpOAuthStorePath(config.dataDir, serverName, server.config.url));
  await store.withSignInLock(async () => {
    const pending = await store.readPending();
    if (!pending || pending.authorization.state !== response.state || Date.now() > pending.expiresAt) {
      throw new Error("This MCP sign-in expired or is no longer active. Start it again.");
    }
    // Token refresh and interactive sign-in both replace the same durable grant.
    // Serialize the code exchange with refreshes, but never hold this lock while
    // the user is in the browser.
    await store.withRefreshLock(async () => {
      await completeMcpSignIn({
        serverUrl: server.config.url,
        store,
        settings: oauthSettings(oauth),
        clientName: "Tandoor",
        redirectUrl: config.mcpOAuthRedirectUri,
        authorization: pending.authorization,
        response,
      });
      await store.clearPending();
    });
  });
}

export async function cancelMcpOAuthLogin(
  config: WorkerConfig,
  serverName: string,
  server: Extract<ValidMcpServerConfig, { kind: "http" }>,
  state: string,
): Promise<boolean> {
  const store = new FileMcpOAuthStore(mcpOAuthStorePath(config.dataDir, serverName, server.config.url));
  return store.withSignInLock(async () => {
    const pending = await store.readPending();
    if (!pending || (state && pending.authorization.state !== state)) return false;
    await store.clearPending();
    return true;
  });
}

export async function logoutMcpOAuth(
  config: WorkerConfig,
  serverName: string,
  server: Extract<ValidMcpServerConfig, { kind: "http" }>,
): Promise<{ wasConnected: boolean; cancelledLogin: boolean }> {
  const store = new FileMcpOAuthStore(mcpOAuthStorePath(config.dataDir, serverName, server.config.url));
  return store.withSignInLock(() =>
    store.withRefreshLock(async () => {
      const state = await store.load();
      const cancelledLogin = (await store.readPending()) !== undefined;
      await store.clearPending();
      if (!state) return { wasConnected: false, cancelledLogin };

      const { tokens, tokensExpireAt: _tokensExpireAt, codeVerifier: _codeVerifier, oauthState: _oauthState, ...credentials } = state;
      await store.save(credentials);
      return { wasConnected: tokens !== undefined, cancelledLogin };
    }),
  );
}

function oauthSettings(config: NonNullable<import("@earendil-works/pi-mcp").McpHttpServerConfig["oauth"]>): McpOAuthSettings {
  const { authServerMetadataUrl, ...settings } = config;
  return {
    ...settings,
    ...(authServerMetadataUrl
      ? { authServerMetadataUrl: new URL(authServerMetadataUrl) }
      : {}),
  };
}

const MCP_STARTUP_TIMEOUT_MS = 10_000;
const MCP_STARTUP_ATTEMPTS = 2;
const DEFAULT_MCP_TOOL_TIMEOUT_SECONDS = 60;
const MCP_RECONNECT_INITIAL_DELAY_MS = 5_000;
const MCP_RECONNECT_MAX_DELAY_MS = 5 * 60_000;

interface McpExtensionOptions {
  dataDir: string;
  workspaceRoot: string;
  oauthRedirectUri: string;
  onChallenge?: (serverName: string, challenge: OAuthChallenge) => void;
  onConnectionClosed?: (serverName: string, client: McpClient) => void;
}

type McpServerHandle = {
  extension: Extension;
  client?: McpClient;
  error?: unknown;
  retryable: boolean;
  close(): Promise<void>;
};

interface McpServerLifecycle {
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
  private readonly challenges = new Map<string, OAuthChallenge>();
  private readonly options: McpExtensionOptions;

  private constructor(
    private readonly config: WorkerConfig,
    private readonly registry: { install(extension: Extension): void },
    private readonly serverConfigs: Map<string, ValidMcpServerConfig>,
    workspaceRoot: string,
  ) {
    this.options = {
      dataDir: config.dataDir,
      workspaceRoot,
      oauthRedirectUri: config.mcpOAuthRedirectUri,
      onChallenge: (name, challenge) => this.challenges.set(name, challenge),
      onConnectionClosed: (name, client) => this.scheduleReconnect(name, client),
    };
  }

  static async install(
    config: WorkerConfig,
    registry: { install(extension: Extension): void },
    workspaceRoot: string,
  ): Promise<McpRuntime> {
    const serverConfigs = parseMcpServerConfigs(config.mcpServersJson);
    const runtime = new McpRuntime(config, registry, serverConfigs, workspaceRoot);
    const initialized = await Promise.all([...serverConfigs].map(([name, server]) =>
      createMcpServerExtension(name, server, runtime.options),
    ));
    try {
      for (const server of initialized) {
        registry.install(server.extension);
        runtime.servers.set(server.name, {
          generation: 0,
          phase: "ready",
          needsReconcile: false,
          current: server,
          transition: Promise.resolve(),
          retryAttempt: 0,
        });
        if (server.error !== undefined) runtime.logFailure(server.name, server.error);
        if (server.retryable && server.client?.connectionState !== "connected") {
          runtime.scheduleReconnect(server.name, server.client);
        }
      }
      return runtime;
    } catch (error) {
      await Promise.allSettled(initialized.map((server) => server.close()));
      throw error;
    }
  }

  async startLogin(serverName: string): Promise<{
    authorizationUrl?: string;
    state?: string;
    alreadyAuthorized: boolean;
  }> {
    return this.withServerTransition(serverName, async (generation) => {
      const result = await startMcpOAuthLogin(
        this.config,
        serverName,
        this.httpServerConfig(serverName),
        this.challenges.get(serverName),
      );
      this.challenges.delete(serverName);
      if (result.alreadyAuthorized) await this.replaceServer(serverName, generation);
      return result;
    });
  }

  async completeLogin(
    serverName: string,
    state: string,
    code: string,
    iss?: string,
  ): Promise<void> {
    await this.withServerTransition(serverName, async (generation) => {
      await completeMcpOAuthLogin(
        this.config,
        serverName,
        this.httpServerConfig(serverName),
        { state, code, ...(iss ? { iss } : {}) },
      );
      await this.replaceServer(serverName, generation);
    });
  }

  async cancelLogin(serverName: string, state: string): Promise<boolean> {
    return this.withServerTransition(serverName, async (generation) => {
      const cancelled = await cancelMcpOAuthLogin(
        this.config,
        serverName,
        this.httpServerConfig(serverName),
        state,
      );
      return cancelled;
    });
  }

  async logout(serverName: string): Promise<{ wasConnected: boolean; cancelledLogin: boolean }> {
    return this.withServerTransition(serverName, async (generation) => {
      const result = await logoutMcpOAuth(
        this.config,
        serverName,
        this.httpServerConfig(serverName),
      );
      this.challenges.delete(serverName);
      await this.replaceServer(serverName, generation);
      return result;
    });
  }

  async close(): Promise<void> {
    const servers = [...this.servers.values()];
    for (const server of servers) {
      server.generation++;
      server.phase = "closed";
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
        console.warn(`Could not reconnect MCP server "${serverName}":`, error);
      });
    }, Math.min(
      MCP_RECONNECT_INITIAL_DELAY_MS * 2 ** lifecycle.retryAttempt++,
      MCP_RECONNECT_MAX_DELAY_MS,
    ));
    lifecycle.retryTimer.unref?.();
  }

  private httpServerConfig(serverName: string): Extract<ValidMcpServerConfig, { kind: "http" }> {
    const server = this.serverConfigs.get(serverName);
    if (!server || server.kind !== "http") {
      throw new Error(`MCP server "${serverName}" is not a configured Streamable HTTP server.`);
    }
    return server;
  }

  private async withServerTransition<T>(
    serverName: string,
    action: (generation: number) => Promise<T>,
  ): Promise<T> {
    if (!this.serverConfigs.has(serverName)) {
      throw new Error(`MCP server "${serverName}" is not configured.`);
    }
    const lifecycle = this.servers.get(serverName);
    if (!lifecycle || lifecycle.phase === "closed") {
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
    const config = this.serverConfigs.get(serverName);
    if (!config) throw new Error(`MCP server "${serverName}" is not configured.`);
    const next = await createMcpServerExtension(serverName, config, this.options);
    const lifecycle = this.servers.get(serverName);
    if (!lifecycle || isMcpServerClosed(lifecycle)) {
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
      throw error;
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

  private logFailure(serverName: string, error: unknown): void {
    const lifecycle = this.servers.get(serverName);
    const message = failureMessage(error);
    if (!lifecycle || lifecycle.lastFailure === message) return;
    lifecycle.lastFailure = message;
    console.warn(`MCP server "${serverName}" is unavailable; continuing without its tools:`, error);
  }
}

export async function createMcpServerExtension(
  name: string,
  server: import("../../shared/src/mcp-config.js").ValidMcpServerConfig,
  options: McpExtensionOptions,
) {
  const { client, tools: mcpTools, error } = await discoverServer(name, server, options);
  if (client) client.onClose(() => options.onConnectionClosed?.(name, client));
  const names = new Set<string>();
  const tools = client && mcpTools
    ? mcpTools.flatMap((mcpTool) => {
        const toolName = stableToolName(name, mcpTool.name);
        if (names.has(toolName)) {
          console.warn(`MCP server "${name}" returned an indistinguishable tool "${mcpTool.name}"; skipping it.`);
          return [];
        }
        names.add(toolName);
        return [
          createTool(
            client,
            name,
            mcpTool,
            toolName,
            server.config.timeout,
            options.workspaceRoot,
            options.onConnectionClosed,
          ),
        ];
      })
    : [];

  return {
    name,
    ...(client ? { client } : {}),
    ...(error === undefined ? {} : { error }),
    retryable: !(error instanceof McpOAuthAuthorizationRequiredError),
    extension: defineExtension({
      name: `tandoor-mcp-${name}`,
      namespace: {
        name: mcpNamespace(name),
        description: `Tools provided by MCP server "${name}".`,
        instructions: "Use these tools through codemode. Server tools are not directly exposed to the model.",
      },
      tools,
    }),
    close: async () => {
      await client?.close();
    },
  };
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function discoverServer(
  name: string,
  server: import("../../shared/src/mcp-config.js").ValidMcpServerConfig,
  options: McpExtensionOptions,
): Promise<{ client?: McpClient; tools?: Tool[]; error?: unknown }> {
  const deadline = Date.now() + MCP_STARTUP_TIMEOUT_MS;
  let lastError: unknown;

  for (let attempt = 0; attempt < MCP_STARTUP_ATTEMPTS; attempt++) {
    const remainingAttempts = MCP_STARTUP_ATTEMPTS - attempt;
    const attemptTimeoutMs = Math.floor(
      Math.max(0, deadline - Date.now()) / remainingAttempts,
    );
    if (attemptTimeoutMs <= 0) break;

    const client = new McpClient({
      name: "tandoor",
      version: "1.0.0",
      requestTimeoutMs: (server.config.timeout ?? DEFAULT_MCP_TOOL_TIMEOUT_SECONDS) * 1000,
    });
    const store = server.kind === "http"
      ? new FileMcpOAuthStore(mcpOAuthStorePath(options.dataDir, name, server.config.url))
      : undefined;
    const transport = createTransport(
      server,
      store,
      options.oauthRedirectUri,
      (challenge) => options.onChallenge?.(name, challenge),
    );
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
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
        }),
      ]);
      return { client, tools: mcpTools };
    } catch (error) {
      lastError = error;
      controller.abort(error);
      // Wait for both initialization/listing and transport shutdown. McpClient.close()
      // may return early when connect() is already closing the same transport.
      const closing = client.close().catch(() => undefined);
      await Promise.all([discovery.catch(() => undefined), closing]);
      if (Date.now() >= deadline) break;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  return { error: lastError ?? new Error(`MCP server "${name}" did not connect before the startup deadline.`) };
}

function stableToolName(server: string, tool: string): string {
  const identity = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 12);
  const readable = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");
  return `${readable.slice(0, 64 - identity.length - 1)}_${identity}`;
}

function createTransport(
  server: import("../../shared/src/mcp-config.js").ValidMcpServerConfig,
  store: FileMcpOAuthStore | undefined,
  oauthRedirectUri: string,
  onChallenge: (challenge: OAuthChallenge) => void,
): McpTransport {
  if (server.kind === "stdio") {
    const config: McpStdioServerConfig = server.config;
    return new StdioTransport({
      command: config.command,
      ...(config.args ? { args: config.args } : {}),
      ...(config.cwd ? { cwd: config.cwd } : {}),
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      },
      inheritEnv: false,
    });
  }
  const config: McpHttpServerConfig = server.config;
  const oauth = config.oauth ?? {};
  const authProvider = store
    ? createMcpAuthProvider({
        serverUrl: config.url,
        store,
        settings: () => oauthSettings(oauth),
        clientName: "Tandoor",
        redirectUrl: oauthRedirectUri,
        onChallenge,
      })
    : undefined;
  return new StreamableHttpTransport({
    url: config.url,
    ...(authProvider ? { authProvider } : {}),
  });
}

function createTool(
  client: McpClient,
  server: string,
  mcpTool: Tool,
  name: string,
  timeoutSeconds: number | undefined,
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
          ...(timeoutSeconds ? { timeoutMs: timeoutSeconds * 1000 } : {}),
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
