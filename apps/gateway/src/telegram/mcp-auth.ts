import { randomUUID } from "node:crypto";
import { MCP_OAUTH_OPEN_PATH, type TandoorConfig } from "@tandoor/shared/config";
import type { IntegrationInput } from "../integrations/integration-routing.js";
import { workerScope, type TelegramMessageIdentity, type WorkerScope } from "@tandoor/shared/scope";
import { privateChatForWorker } from "./destination.js";
import type { ConnectWorker } from "../workers/worker-client.js";
import type { TelegramUI } from "./ui.js";
import { isMcpServerName, mcpServerDisplayName } from "@tandoor/shared/mcp-config";
import { MCP_LOGIN_TTL_MS } from "@tandoor/shared/mcp-oauth-login";
import {
  parseIntegrationConnectRequest, parseIntegrationName, type IntegrationConnectStatus, type McpLoginIntent,
} from "@tandoor/shared/integration-connect";
import type { GitHubMcpAuth } from "../auth/github-mcp-auth.js";
import { workerMcpLoginBackend, type McpLoginBackend } from "../auth/mcp-login-backend.js";
import {
  publishSignInMessage, replaceSignInMessage, retireSignInMessage, SignInMessageNotConfirmed, type TelegramSignInRecovery,
} from "./sign-in-recovery.js";

type EnqueueConnected = (owner: string, id: string, text: string) => Promise<void>;

interface ActiveMcpLogin {
  state: string;
  serverName: string;
  userId: number;
  chatId: number;
  backend: McpLoginBackend;
  authorizationUrl: string;
  expiresAt: number;
  expiryTimer: ReturnType<typeof setTimeout>;
  messageId?: number;
  /** The request to continue after approval. */
  waitingTask?: string;
  completion?: Promise<"success" | "failed">;
}

function connectedEvent(name: string, waitingTask: string): string {
  return [
    `Tandoor sign-in event: ${name} is now connected and the user has been told, so don't announce it.`,
    `This request was waiting for it: ${JSON.stringify(waitingTask)}`,
    "Continue it now from the conversation, without asking them to repeat anything.",
    "If they have since cancelled it or moved on, don't start it: say in one short line that you still can if they want.",
    "If it needs another sign-in that is still pending, name that one in one short line and stop; don't send another button.",
  ].join(" ");
}

/** A code that arrives at another server's callback was issued for that server and must not reach this one. */
function isLoginCallback(login: ActiveMcpLogin, url: URL): boolean {
  const redirect = URL.parse(new URL(login.authorizationUrl).searchParams.get("redirect_uri") ?? "");
  return redirect?.origin === url.origin && redirect.pathname === url.pathname;
}

export class TelegramMcpAuth {
  /** Callback routing only; the OAuth backend owns and validates the transaction. */
  private readonly logins = new Map<string, ActiveMcpLogin>();
  /** Keep transitions for one user/server ordered without blocking other users or servers. */
  private readonly operations = new Map<string, Promise<void>>();
  private enqueueConnected: EnqueueConnected | undefined;

  constructor(
    private readonly ui: TelegramUI,
    private readonly config: Pick<TandoorConfig, "mcpOAuthRedirectUri">,
    private readonly connectWorker: ConnectWorker,
    private readonly github: GitHubMcpAuth,
    private readonly recovery: TelegramSignInRecovery,
  ) {}

  start(enqueueConnected: EnqueueConnected): void {
    this.enqueueConnected = enqueueConnected;
  }

  async connectForWorker(
    scope: WorkerScope, request: IntegrationInput, signal: AbortSignal,
    recordPrompt: (owner: string, task: string) => Promise<void>,
  ): Promise<string> {
    const identity = this.workerIdentity(scope, request);
    const { integration, intent, waitingTask, replyTo } = parseIntegrationConnectRequest(request.payload);
    signal.throwIfAborted();
    const status = await this.begin(identity, integration, intent, waitingTask).catch((error: unknown): IntegrationConnectStatus => {
      if (error instanceof SignInMessageNotConfirmed) return "unconfirmed";
      throw error;
    });
    if (status === "sent" && replyTo) {
      // The button is already in the chat. At worst the bot's own reply appears as well.
      await recordPrompt(scope.id, replyTo).catch((error: unknown) => console.warn("Could not record the sign-in prompt:", error));
    }
    return JSON.stringify(status);
  }

  /** The worker already deleted the server and its pending sign-in; drop the Telegram side to match. */
  async forgetForWorker(scope: WorkerScope, request: IntegrationInput): Promise<string> {
    const identity = this.workerIdentity(scope, request);
    const serverName = parseIntegrationName(request.payload);
    await this.withServerOperation(identity.senderId, serverName, async () => this.retireLogins(identity, serverName));
    return JSON.stringify(null);
  }

  async signOutForWorker(scope: WorkerScope, request: IntegrationInput): Promise<string> {
    const identity = this.workerIdentity(scope, request);
    const serverName = parseIntegrationName(request.payload);
    this.assertServer(serverName);
    return this.withServerOperation(identity.senderId, serverName, async () => {
      const backend = await this.loginBackend(scope, serverName);
      const { wasConnected } = await backend.logout();
      this.retireLogins(identity, serverName);
      return JSON.stringify({ wasConnected });
    });
  }

  private workerIdentity(scope: WorkerScope, request: IntegrationInput): TelegramMessageIdentity {
    const identity = privateChatForWorker(scope, request.conversationKey);
    if (!identity || !this.ui.isAllowed(identity)) {
      throw new Error("Integration sign-in is available only in your authorized private chat.");
    }
    return identity;
  }

  private retireLogins(identity: TelegramMessageIdentity, serverName: string): void {
    this.recovery.forget(identity.senderId, serverName);
    for (const login of [...this.logins.values()]) {
      if (login.userId !== identity.senderId || login.serverName !== serverName) continue;
      this.removeLogin(login.state);
      void retireSignInMessage(this.ui.bot.api, login.chatId, login.messageId,
        `This ${mcpServerDisplayName(serverName)} sign-in is no longer needed.`);
    }
  }

  async begin(
    identity: TelegramMessageIdentity,
    serverName: string,
    intent: McpLoginIntent,
    waitingTask?: string,
  ): Promise<IntegrationConnectStatus> {
    if (identity.chatType !== "private") throw new Error("MCP sign-in is available in private chat only.");
    this.assertServer(serverName);
    return this.withServerOperation(identity.senderId, serverName, async () => {
      const backend = await this.loginBackend(workerScope(identity), serverName);
      const result = await backend.start(intent);
      if (result.kind === "no_offer") return "no_offer";
      this.recovery.forget(identity.senderId, serverName);
      // A replacement link still belongs to the request that needed the first one.
      const replacedTask = this.removeLogins(identity.senderId, serverName);
      const waiting = waitingTask ?? replacedTask;
      if (result.kind === "authorized") return "connected";

      const displayName = mcpServerDisplayName(serverName);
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
        ...(waiting ? { waitingTask: waiting } : {}),
      };
      this.logins.set(state, login);
      try {
        const text = [
          `Connect ${displayName} to your Tandoor account. Tap the button below and approve access.`,
          waiting ? "I’ll continue your request after that." : "Then return to Telegram.",
          ...(copyLinkAvailable ? ["If needed, use Copy Link and paste it into your browser."] : []),
        ].join(" ");
        login.messageId = await publishSignInMessage(
          this.ui.bot.api, identity.chatId, undefined, text,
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

  serverNameForState(state: string): string | undefined {
    return this.validLogin(state)?.serverName;
  }

  async completeCallback(url: URL): Promise<"success" | "failed"> {
    const state = url.searchParams.get("state") ?? "";
    const login = this.validLogin(state);
    if (!login || !isLoginCallback(login, url)) return "failed";
    if (login.completion) return login.completion;

    const completion = this.withServerOperation(login.userId, login.serverName, async () => {
      if (this.logins.get(state) !== login) return "failed";
      return this.finishLogin(login, url);
    });
    login.completion = completion;
    return completion;
  }

  private async finishLogin(login: ActiveMcpLogin, url: URL): Promise<"success" | "failed"> {
    const name = mcpServerDisplayName(login.serverName);
    // Telegram delivery cannot change the outcome of the OAuth exchange.
    const notify = (text: string) => replaceSignInMessage(this.ui.bot.api, login.chatId, login.messageId, text);
    try {
      await login.backend.complete({
        state: login.state,
        code: url.searchParams.get("code") ?? "",
        issuer: url.searchParams.get("iss") ?? "",
        oauthError: url.searchParams.get("error") ?? "",
        oauthErrorDescription: url.searchParams.get("error_description") ?? "",
      });
      await notify(`${name} is connected to your Tandoor account.`);
      await this.continueWaitingTask(login.userId, login.serverName, login.waitingTask);
      return "success";
    } catch (error) {
      await notify(`Could not connect ${name}: ${error instanceof Error ? error.message : "MCP sign-in failed."}`);
      return "failed";
    } finally {
      this.removeLogin(login.state);
    }
  }

  private async continueWaitingTask(userId: number, serverName: string, waitingTask: string | undefined): Promise<void> {
    if (!waitingTask) return;
    try {
      await this.enqueueConnected?.(String(userId), randomUUID(), connectedEvent(mcpServerDisplayName(serverName), waitingTask));
    } catch (error) {
      // The account is connected either way; the user can still repeat the request.
      console.warn(`Could not continue the request waiting for "${serverName}":`, error);
    }
  }

  private async expireLogin(login: ActiveMcpLogin): Promise<void> {
    await this.withServerOperation(login.userId, login.serverName, async () => {
      if (this.logins.get(login.state) !== login || login.completion) return;
      this.removeLogin(login.state);
      const identity: TelegramMessageIdentity = { senderId: login.userId, chatId: login.chatId, chatType: "private" };
      const name = mcpServerDisplayName(login.serverName);
      await this.recovery.show(identity, login.serverName, login.messageId, `Your ${name} sign-in timed out.`, async () => {
        const result = await this.begin(identity, login.serverName, "explicit", login.waitingTask);
        if (result === "connected") await this.continueWaitingTask(login.userId, login.serverName, login.waitingTask);
        return result === "sent" || result === "connected" ? result : "not_sent";
      });
    });
  }

  stop(): void {
    for (const state of this.logins.keys()) this.removeLogin(state);
  }

  private async withServerOperation<T>(
    userId: number,
    serverName: string,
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

  private assertServer(serverName: string): void {
    if (!isMcpServerName(serverName)) throw new Error("Invalid MCP server name.");
    if (serverName === "google") {
      // Sign-in retries use this key for Google Workspace.
      throw new Error('MCP sign-in is unavailable for a server named "google"; the operator must rename it.');
    }
    if (serverName === "github") {
      this.github.assertConfigured();
    }
  }

  private async loginBackend(scope: WorkerScope, serverName: string): Promise<McpLoginBackend> {
    const worker = await this.connectWorker(scope);
    return serverName === "github" ? this.github.loginBackend(scope, worker) : workerMcpLoginBackend(worker, serverName);
  }

  /** Returns the request the removed sign-in was for, if any. */
  private removeLogins(userId: number, serverName: string): string | undefined {
    let waitingTask: string | undefined;
    for (const [state, login] of this.logins) {
      if (login.userId !== userId || login.serverName !== serverName) continue;
      waitingTask = login.waitingTask;
      this.removeLogin(state);
    }
    return waitingTask;
  }

  private removeLogin(state: string): void {
    const login = this.logins.get(state);
    if (!login) return;
    clearTimeout(login.expiryTimer);
    this.logins.delete(state);
  }
}
