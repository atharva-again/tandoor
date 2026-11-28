import type { TandoorConfig } from "../../shared/src/config.js";
import type { TelegramMessageIdentity } from "../../shared/src/scope.js";
import { workerScope } from "../../shared/src/scope.js";
import type { WorkerClient } from "../../shared/src/grpc.js";
import { unary, type ConnectWorker } from "./worker-client.js";
import type { TelegramUI } from "./telegram-ui.js";
import { MCP_OAUTH_OPEN_PATH } from "../../shared/src/config.js";
import { parseMcpServerConfigs } from "../../shared/src/mcp-config.js";

function displayServerName(serverName: string): string {
  return `${serverName[0]!.toUpperCase()}${serverName.slice(1)}`;
}

interface ActiveMcpLogin {
  state: string;
  serverName: string;
  userId: number;
  chatId: number;
  worker: WorkerClient;
  authorizationUrl: string;
  expiresAt: number;
  expiryTimer: ReturnType<typeof setTimeout>;
  completion?: Promise<"success" | "failed">;
}

export class TelegramMcpAuth {
  /** Routing details only; the worker owns the OAuth transaction and validates its state. */
  private readonly logins = new Map<string, ActiveMcpLogin>();
  /** Keep transitions for one user/server ordered without blocking other users or servers. */
  private readonly operations = new Map<string, Promise<void>>();
  private readonly servers: ReturnType<typeof parseMcpServerConfigs>;

  constructor(
    private readonly ui: TelegramUI,
    private readonly config: Pick<TandoorConfig, "mcpOAuthRedirectUri" | "mcpServersJson">,
    private readonly connectWorker: ConnectWorker,
  ) {
    this.servers = parseMcpServerConfigs(config.mcpServersJson);
  }

  async begin(
    identity: TelegramMessageIdentity,
    serverName: string,
    announceStarting: () => Promise<void>,
  ): Promise<void> {
    if (identity.chatType !== "private") throw new Error("MCP sign-in is available in private chat only.");
    this.assertServer(serverName);
    return this.withServerOperation(identity.senderId, serverName, async () => {
      await announceStarting();
      const worker = await this.connectWorker(workerScope(identity));
      const displayName = displayServerName(serverName);
      const result = await unary(worker, "startMcpLogin", { serverName });
      if (!result.accepted) throw new Error(result.error || "Could not start MCP sign-in.");
      this.removeLogins(identity.senderId, serverName);
      if (result.alreadyAuthorized) {
        await this.ui.bot.api.sendMessage(identity.chatId, `${displayName} is already connected.`);
        return;
      }
      if (!result.state || !result.authorizationUrl) {
        throw new Error("The MCP server returned an incomplete sign-in response.");
      }
      let authorizationUrl: URL;
      try {
        authorizationUrl = new URL(result.authorizationUrl);
      } catch {
        await unary(worker, "cancelMcpLogin", { serverName, state: result.state }).catch(() => undefined);
        throw new Error("The MCP server returned an invalid sign-in URL.");
      }
      if (authorizationUrl.protocol !== "https:") {
        await unary(worker, "cancelMcpLogin", { serverName, state: result.state }).catch(() => undefined);
        throw new Error("The MCP authorization server returned an unsafe sign-in URL.");
      }
      const openUrl = new URL(MCP_OAUTH_OPEN_PATH, this.config.mcpOAuthRedirectUri);
      openUrl.searchParams.set("state", result.state);
      const copyLink = openUrl.toString();
      const copyLinkAvailable = copyLink.length <= 256;
      const expiryTimer = setTimeout(() => this.removeLogin(result.state!), 9 * 60_000);
      expiryTimer.unref?.();
      this.logins.set(result.state, {
        state: result.state,
        serverName,
        userId: identity.senderId,
        chatId: identity.chatId,
        worker,
        authorizationUrl: authorizationUrl.href,
        expiresAt: Date.now() + 9 * 60_000,
        expiryTimer,
      });
      try {
        await this.ui.bot.api.sendMessage(
          identity.chatId,
          `Connect ${displayName} to your Tandoor account. Tap the button below, approve access, then return to Telegram.${copyLinkAvailable ? " If needed, use Copy Link and paste it into your browser." : ""}`,
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: `Connect ${displayName}`, url: copyLink }],
                ...(copyLinkAvailable ? [[{ text: "Copy Link", copy_text: { text: copyLink } }]] : []),
              ],
            },
          },
        );
      } catch (error) {
        this.removeLogin(result.state);
        await unary(worker, "cancelMcpLogin", { serverName, state: result.state }).catch(() => undefined);
        throw error;
      }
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
      const result = await unary(login.worker, "completeMcpLogin", {
        serverName: login.serverName,
        state: login.state,
        code,
        issuer: url.searchParams.get("iss") ?? "",
        oauthError,
        oauthErrorDescription,
      });
      if (!result.accepted) throw new Error(result.error || "MCP sign-in was not accepted.");
      await this.ui.bot.api.sendMessage(
        login.chatId,
        `${displayServerName(login.serverName)} is connected to your Tandoor account.`,
      ).catch(() => undefined);
      return "success";
    } catch (error) {
      await this.ui.bot.api.sendMessage(
        login.chatId,
        `Could not connect ${displayServerName(login.serverName)}: ${error instanceof Error ? error.message : "MCP sign-in failed."}`,
      ).catch(() => undefined);
      return "failed";
    } finally {
      this.removeLogin(login.state);
    }
  }

  async cancel(
    identity: TelegramMessageIdentity,
    serverName: string,
    announceStarting: () => Promise<void>,
  ): Promise<"cancelled" | "not_pending"> {
    if (identity.chatType !== "private") throw new Error("MCP sign-in is available in private chat only.");
    this.assertServer(serverName);
    return this.withServerOperation(identity.senderId, serverName, async () => {
      await announceStarting();
      const pending = [...this.logins.values()].find((login) =>
        login.userId === identity.senderId && login.serverName === serverName,
      );
      if (!pending) {
        const worker = await this.connectWorker(workerScope(identity));
        const result = await unary(worker, "cancelMcpLogin", { serverName, state: "" });
        if (result.status === "unspecified") throw new Error(result.error || "Could not cancel MCP sign-in.");
        return result.status;
      }
      const result = await unary(pending.worker, "cancelMcpLogin", { serverName, state: pending.state });
      if (result.status === "unspecified") throw new Error(result.error || "Could not cancel MCP sign-in.");
      if (result.status === "cancelled") this.removeLogin(pending.state);
      return result.status;
    });
  }

  async logout(
    identity: TelegramMessageIdentity,
    serverName: string,
    announceStarting: () => Promise<void>,
  ): Promise<{ wasConnected: boolean; cancelledLogin: boolean }> {
    if (identity.chatType !== "private") throw new Error("MCP sign-out is available in private chat only.");
    this.assertServer(serverName);
    return this.withServerOperation(identity.senderId, serverName, async () => {
      await announceStarting();
      const worker = await this.connectWorker(workerScope(identity));
      const result = await unary(worker, "logoutMcp", { serverName });
      if (!result.accepted) throw new Error(result.error || `Could not disconnect ${serverName}.`);
      this.removeLogins(identity.senderId, serverName);
      return { wasConnected: result.wasConnected, cancelledLogin: result.cancelledLogin };
    });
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
    if (!login || Date.now() > login.expiresAt) {
      if (login) this.removeLogin(state);
      return undefined;
    }
    return login;
  }

  private assertServer(serverName: string): void {
    if (this.servers.get(serverName)?.kind !== "http") {
      throw new Error(`"${serverName}" is not a configured HTTP MCP server.`);
    }
  }

  private removeLogins(userId: number, serverName: string): void {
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
