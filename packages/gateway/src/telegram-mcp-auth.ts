import { MCP_OAUTH_OPEN_PATH, type TandoorConfig } from "../../shared/src/config.js";
import type { IntegrationRequest } from "../../shared/src/grpc.js";
import { conversationKey, workerScope, type TelegramMessageIdentity, type WorkerScope } from "../../shared/src/scope.js";
import type { ConnectWorker } from "./worker-client.js";
import type { TelegramUI } from "./telegram-ui.js";
import { MCP_SIGN_IN_NAMES, parseMcpServerConfigs, type McpSignInService } from "../../shared/src/mcp-config.js";
import { MCP_LOGIN_TTL_MS } from "../../shared/src/mcp-oauth-login.js";
import { parseIntegrationConnectRequest, type IntegrationConnectStatus, type McpLoginIntent } from "../../shared/src/integration-connect.js";
import type { GitHubMcpAuth } from "./github-mcp-auth.js";
import { workerMcpLoginBackend, type McpLoginBackend } from "./mcp-login-backend.js";
import { publishSignInMessage, SignInMessageNotConfirmed, type TelegramSignInRecovery } from "./telegram-sign-in-recovery.js";

interface ActiveMcpLogin {
  state: string;
  serverName: McpSignInService;
  userId: number;
  chatId: number;
  backend: McpLoginBackend;
  authorizationUrl: string;
  expiresAt: number;
  expiryTimer: ReturnType<typeof setTimeout>;
  messageId?: number;
  completion?: Promise<"success" | "failed">;
}

export class TelegramMcpAuth {
  /** Callback routing only; the OAuth backend owns and validates the transaction. */
  private readonly logins = new Map<string, ActiveMcpLogin>();
  /** Keep transitions for one user/server ordered without blocking other users or servers. */
  private readonly operations = new Map<string, Promise<void>>();
  private readonly servers: ReturnType<typeof parseMcpServerConfigs>;

  constructor(
    private readonly ui: TelegramUI,
    private readonly config: Pick<TandoorConfig, "mcpOAuthRedirectUri" | "mcpServersJson">,
    private readonly connectWorker: ConnectWorker,
    private readonly github: GitHubMcpAuth,
    private readonly recovery: TelegramSignInRecovery,
  ) {
    this.servers = parseMcpServerConfigs(config.mcpServersJson);
  }

  async connectForWorker(scope: WorkerScope, request: IntegrationRequest, signal: AbortSignal): Promise<string> {
    const userId = Number(scope.id);
    const identity: TelegramMessageIdentity = { senderId: userId, chatId: userId, chatType: "private" };
    if (!Number.isSafeInteger(userId) || userId <= 0 || String(userId) !== scope.id ||
      request.conversationKey !== conversationKey(identity) || !this.ui.isAllowed(identity)) {
      throw new Error("Integration sign-in is available only in your authorized private chat.");
    }
    const { integration, intent } = parseIntegrationConnectRequest(JSON.parse(request.payloadJson));
    signal.throwIfAborted();
    return JSON.stringify(await this.begin(identity, integration, intent));
  }

  async begin(
    identity: TelegramMessageIdentity,
    serverName: McpSignInService,
    intent: McpLoginIntent,
  ): Promise<IntegrationConnectStatus> {
    if (identity.chatType !== "private") throw new Error("MCP sign-in is available in private chat only.");
    this.assertServer(serverName);
    return this.withServerOperation(identity.senderId, serverName, async () => {
      const backend = await this.loginBackend(workerScope(identity), serverName);
      const result = await backend.start(intent);
      if (result.kind === "no_offer") return "no_offer";
      this.recovery.forget(identity.senderId, serverName);
      this.removeLogins(identity.senderId, serverName);
      if (result.kind === "authorized") return "connected";

      const displayName = MCP_SIGN_IN_NAMES[serverName];
      const { state } = result;
      const authorizationUrl = URL.parse(result.authorizationUrl);
      if (authorizationUrl?.protocol !== "https:") {
        await backend.cancel(state).catch(() => undefined);
        throw new Error(authorizationUrl
          ? "The MCP authorization server returned an unsafe sign-in URL."
          : "The MCP server returned an invalid sign-in URL.");
      }
      const openUrl = new URL(MCP_OAUTH_OPEN_PATH, this.config.mcpOAuthRedirectUri);
      openUrl.searchParams.set("state", state);
      const copyLink = openUrl.toString();
      const copyLinkAvailable = copyLink.length <= 256;
      const expiryTimer = setTimeout(() => {
        const login = this.logins.get(state);
        if (login) void this.expireLogin(login).catch(() => undefined);
      }, MCP_LOGIN_TTL_MS);
      expiryTimer.unref?.();
      const login: ActiveMcpLogin = {
        state,
        serverName,
        userId: identity.senderId,
        chatId: identity.chatId,
        backend,
        authorizationUrl: authorizationUrl.href,
        expiresAt: Date.now() + MCP_LOGIN_TTL_MS,
        expiryTimer,
      };
      this.logins.set(state, login);
      try {
        const consent = serverName === "cloudflare"
          ? "Tap the button below. On Cloudflare’s consent screen, choose Full access for the widest coverage, or choose fewer permissions."
          : "Tap the button below and approve access.";
        login.messageId = await publishSignInMessage(
          this.ui.bot.api, identity.chatId, undefined,
          `Connect ${displayName} to your Tandoor account. ${consent} Then return to Telegram.${copyLinkAvailable ? " If needed, use Copy Link and paste it into your browser." : ""}`,
          {
            inline_keyboard: [
              [{ text: `Connect ${displayName}`, url: copyLink }],
              ...(copyLinkAvailable ? [[{ text: "Copy Link", copy_text: { text: copyLink } }]] : []),
            ],
          },
        );
      } catch (error) {
        // Telegram may already have delivered a usable link. Keep it valid until expiry.
        if (error instanceof SignInMessageNotConfirmed) {
          throw new SignInMessageNotConfirmed("Check below for a new sign-in message before trying again.", { cause: error });
        }
        this.removeLogin(state);
        await backend.cancel(state).catch(() => undefined);
        throw error;
      }
      return "sent";
    });
  }

  authorizationUrl(state: string): string | undefined {
    const login = this.validLogin(state);
    return login?.authorizationUrl;
  }

  serverNameForState(state: string): McpSignInService | undefined {
    return this.validLogin(state)?.serverName;
  }

  async completeCallback(url: URL): Promise<"success" | "failed"> {
    const state = url.searchParams.get("state") ?? "";
    const login = this.validLogin(state);
    if (!login) return "failed";
    if (login.completion) return login.completion;

    const completion = this.withServerOperation(login.userId, login.serverName, async () => {
      if (this.logins.get(state) !== login) return "failed";
      return this.finishLogin(login, url);
    });
    login.completion = completion;
    return completion;
  }

  private async finishLogin(login: ActiveMcpLogin, url: URL): Promise<"success" | "failed"> {
    const oauthError = url.searchParams.get("error") ?? "";
    const oauthErrorDescription = url.searchParams.get("error_description") ?? "";
    const code = url.searchParams.get("code") ?? "";
    try {
      await login.backend.complete({
        state: login.state,
        code,
        issuer: url.searchParams.get("iss") ?? "",
        oauthError,
        oauthErrorDescription,
      });
      await this.ui.bot.api.sendMessage(
        login.chatId,
        `${MCP_SIGN_IN_NAMES[login.serverName]} is connected to your Tandoor account.`,
      ).catch(() => undefined);
      return "success";
    } catch (error) {
      await this.ui.bot.api.sendMessage(
        login.chatId,
        `Could not connect ${MCP_SIGN_IN_NAMES[login.serverName]}: ${error instanceof Error ? error.message : "MCP sign-in failed."}`,
      ).catch(() => undefined);
      return "failed";
    } finally {
      this.removeLogin(login.state);
    }
  }

  private async expireLogin(login: ActiveMcpLogin): Promise<void> {
    await this.withServerOperation(login.userId, login.serverName, async () => {
      if (this.logins.get(login.state) !== login || login.completion) return;
      this.removeLogin(login.state);
      const identity: TelegramMessageIdentity = { senderId: login.userId, chatId: login.chatId, chatType: "private" };
      const name = MCP_SIGN_IN_NAMES[login.serverName];
      await this.recovery.show(identity, login.serverName, login.messageId, `Your ${name} sign-in timed out.`, async () => {
        const result = await this.begin(identity, login.serverName, "explicit");
        return result === "sent" || result === "connected" ? result : "not_sent";
      });
    });
  }

  stop(): void {
    for (const state of this.logins.keys()) this.removeLogin(state);
  }

  async cancel(
    identity: TelegramMessageIdentity,
    serverName: McpSignInService,
    announceStarting: () => Promise<void>,
  ): Promise<"cancelled" | "not_pending"> {
    if (identity.chatType !== "private") throw new Error("MCP sign-in is available in private chat only.");
    this.assertServer(serverName);
    return this.withServerOperation(identity.senderId, serverName, async () => {
      this.recovery.forget(identity.senderId, serverName);
      await announceStarting();
      const pending = [...this.logins.values()].find((login) =>
        login.userId === identity.senderId && login.serverName === serverName,
      );
      const backend = pending?.backend ?? await this.loginBackend(workerScope(identity), serverName);
      const cancelled = await backend.cancel(pending?.state ?? "");
      if (pending && cancelled) this.removeLogin(pending.state);
      return cancelled ? "cancelled" : "not_pending";
    });
  }

  async logout(
    identity: TelegramMessageIdentity,
    serverName: McpSignInService,
    announceStarting: () => Promise<void>,
  ): Promise<{ wasConnected: boolean; cancelledLogin: boolean }> {
    if (identity.chatType !== "private") throw new Error("MCP sign-out is available in private chat only.");
    this.assertServer(serverName);
    return this.withServerOperation(identity.senderId, serverName, async () => {
      this.recovery.forget(identity.senderId, serverName);
      await announceStarting();
      const backend = await this.loginBackend(workerScope(identity), serverName);
      const result = await backend.logout();
      this.removeLogins(identity.senderId, serverName);
      return result;
    });
  }

  private async withServerOperation<T>(
    userId: number,
    serverName: McpSignInService,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = `${userId}\0${serverName}`;
    const previous = this.operations.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.operations.set(key, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.operations.get(key) === current) this.operations.delete(key);
    }
  }

  private validLogin(state: string): ActiveMcpLogin | undefined {
    const login = this.logins.get(state);
    if (!login || Date.now() >= login.expiresAt) {
      if (login) void this.expireLogin(login).catch(() => undefined);
      return undefined;
    }
    return login;
  }

  private assertServer(serverName: McpSignInService): void {
    if (serverName === "github") {
      this.github.assertConfigured();
      return;
    }
    const server = this.servers.get(serverName);
    if (server?.kind !== "http") {
      throw new Error(`"${serverName}" is not a configured HTTP MCP server.`);
    }
  }

  private async loginBackend(scope: WorkerScope, serverName: McpSignInService): Promise<McpLoginBackend> {
    const worker = await this.connectWorker(scope);
    return serverName === "github" ? this.github.loginBackend(scope, worker) : workerMcpLoginBackend(worker, serverName);
  }

  private removeLogins(userId: number, serverName: McpSignInService): void {
    for (const [state, login] of this.logins) {
      if (login.userId === userId && login.serverName === serverName) this.removeLogin(state);
    }
  }

  private removeLogin(state: string): void {
    const login = this.logins.get(state);
    if (!login) return;
    clearTimeout(login.expiryTimer);
    this.logins.delete(state);
  }
}
