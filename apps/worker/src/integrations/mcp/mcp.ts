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
import { hostedGitHubServer, METAKIP_MCP_URL, parseMcpServerConfigs, type HttpMcpServerConfig, type ValidMcpServerConfig } from "@tandoor/shared/mcp-config";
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
import { FileMcpOAuthStore, mcpOAuthStorePath } from "@tandoor/shared/mcp-oauth-store";
import type { WorkerConfig } from "../../config.js";

function httpOAuthClient(
  dataDir: string, name: string, config: McpHttpServerConfig, redirectUrl: string,
): McpOAuthClient {
  const { authServerMetadataUrl, ...oauth } = config.oauth ?? {};
  const settings: McpOAuthSettings = {
    ...oauth,
    ...(authServerMetadataUrl ? { authServerMetadataUrl: new URL(authServerMetadataUrl) } : {}),
  };
  const path = mcpOAuthStorePath(dataDir, name, config.url);
  return { serverUrl: config.url, clientName: "Tandoor", redirectUrl, settings, store: new FileMcpOAuthStore(path) };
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
  github?: { server: HttpMcpServerConfig; authProvider: AuthProvider };
  recordLoginChallenge: (serverName: string, challenge: McpLoginChallenge) => void;
  onConnectionClosed?: (serverName: string, client: McpClient) => void;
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
  | { kind: "failed"; error: unknown };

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
  private readonly challenges = new Map<string, McpLoginChallenge & { loginState?: string }>();
  private readonly options: McpExtensionOptions;

  private constructor(
    private readonly config: WorkerConfig,
    private readonly registry: { install(extension: Extension): void },
    private readonly serverConfigs: Map<string, ValidMcpServerConfig>,
    workspaceRoot: string,
    githubAuth: AuthProvider,
  ) {
    const githubServer = hostedGitHubServer(serverConfigs);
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
    registry: { install(extension: Extension): void },
    workspaceRoot: string,
    githubAuth: AuthProvider,
  ): Promise<McpRuntime> {
    const serverConfigs = parseMcpServerConfigs(config.mcpServersJson);
    const runtime = new McpRuntime(config, registry, serverConfigs, workspaceRoot, githubAuth);
    const { options } = runtime;
    // GitHub discovery must wait for the gateway to attach the token channel.
    const initialized = await Promise.all([...serverConfigs].map(([name, server]) =>
      server === options.github?.server
        ? serverHandle(name, server, options, { kind: "deferred" })
        : runtime.openServer(name, server),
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
      throw new Error("Could not install worker MCP extensions.", { cause: error });
    }
  }

  async startLogin(serverName: string, intent: McpLoginIntent): Promise<McpLoginStart> {
    return this.withServerTransition(serverName, async (generation) => {
      const client = this.workerOAuthClient(serverName);
      const request = this.challenges.get(serverName);
      const result = await startMcpOAuthLogin(client, intent, {
        // These official endpoints can start sign-in without a prior auth challenge.
        offerWithoutGrant: serverName === "cloudflare" ||
          serverName === "posthog" ||
          client.serverUrl === METAKIP_MCP_URL,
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

  private workerOAuthClient(name: string): McpOAuthClient {
    const server = this.serverConfigs.get(name);
    if (!server || server.kind !== "http") {
      throw new Error(`MCP server "${name}" is not a configured Streamable HTTP server.`);
    }
    if (server === this.options.github?.server) throw new Error("GitHub sign-in is managed by the gateway.");
    return httpOAuthClient(this.config.dataDir, name, server.config, this.config.mcpOAuthRedirectUri);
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
    const next = await this.openServer(serverName, config);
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

  private async openServer(name: string, server: ValidMcpServerConfig): Promise<McpServerHandle> {
    if (name === "cloudflare") {
      let grant;
      try {
        grant = await this.workerOAuthClient(name).store.load();
      } catch (error) {
        // JSON parse errors may quote the credential file.
        const failure = error instanceof SyntaxError ? new Error("Saved Cloudflare sign-in data is invalid.") : error;
        return serverHandle(name, server, this.options, { kind: "failed", error: failure });
      }
      if (!grant?.tokens?.access_token) {
        return serverHandle(name, server, this.options, { kind: "deferred" });
      }
    }
    return serverHandle(name, server, this.options, await discoverServer(name, server, this.options));
  }

  private logFailure(serverName: string, error: unknown): void {
    const lifecycle = this.servers.get(serverName);
    const message = failureMessage(error);
    if (!lifecycle || lifecycle.lastFailure === message) return;
    lifecycle.lastFailure = message;
    console.warn(`MCP server "${serverName}" is unavailable; continuing without its tools:`, error);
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
    ...(discovery.kind === "failed" ? { error: discovery.error } : {}),
    retryable: discovery.kind === "connected" ||
      (discovery.kind === "failed" && !(discovery.error instanceof McpOAuthAuthorizationRequiredError)),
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
  server: ValidMcpServerConfig,
  options: McpExtensionOptions,
): Promise<McpDiscovery> {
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
    const transport = createTransport(name, server, options);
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
      return { kind: "connected", client, tools: mcpTools };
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

  return { kind: "failed", error: lastError ?? new Error(`MCP server "${name}" did not connect before the startup deadline.`) };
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
  const config = server.config;
  if (server === options.github?.server) {
    return new StreamableHttpTransport({ url: config.url, authProvider: options.github.authProvider });
  }
  const oauth = httpOAuthClient(options.dataDir, name, config, options.oauthRedirectUri);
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
  return new StreamableHttpTransport({ url: config.url, authProvider });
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
