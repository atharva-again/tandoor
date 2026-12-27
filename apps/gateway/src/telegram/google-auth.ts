import { randomUUID } from "node:crypto";
import type { Context } from "grammy";
import type {
  GoogleLoginCancelResponse,
  GoogleLoginStartResponse,
  WorkerClient,
} from "@tandoor/protocol";
import { GOOGLE_OAUTH_OPEN_PATH, type TandoorConfig } from "@tandoor/shared/config";
import type { TelegramMessageIdentity } from "@tandoor/shared/scope";
import {
  type OAuthCallbackOptions,
  type GoogleOAuthSession,
  type GoogleLoginCompletionResult,
  type GoogleLoginExpiryResult,
} from "../auth/oauth-callback-server.js";
import {
  googleAccountButtonLabel,
  isGoogleAccountEmail,
  isGoogleCallbackUrl,
  messageText,
  parseCommand,
  type InlineKeyboardButton,
  type InlineKeyboardMarkup,
} from "./base.js";
import type { TelegramUI } from "./ui.js";
import { unary, type ConnectWorker } from "../workers/worker-client.js";
import type { TelegramLoginCoordinator } from "./login-coordinator.js";
import { publishSignInMessage, replaceSignInMessage, SignInMessageNotConfirmed, type TelegramSignInRecovery } from "./sign-in-recovery.js";
import { classifyTelegramSendFailure, withTelegramDeadline } from "./send-policy.js";
import { startCommandDraft, startTyping, type UpdateCommandDraft } from "./response-presenter.js";

interface ActiveGoogleLogin extends GoogleOAuthSession {
  flowId: string;
  userId: number;
  worker: WorkerClient;
  authChatId: number;
  statusMessageId?: number;
  expiryTimer?: ReturnType<typeof setTimeout>;
  expiring?: Promise<GoogleLoginExpiryResult>;
  release(): void;
}

type GoogleAction =
  | { type: "show_google_logout_accounts" }
  | { type: "select_google_logout_account" | "execute_google_logout"; email: string }
  | { type: "cancel_google_login"; flowId: string };

const GOOGLE_PROMPT_MS = 9 * 60_000;
type MessageDelivery = "sent" | "not_sent" | "unconfirmed";
type GooglePromptOutcome = MessageDelivery | "email_requested";

export class TelegramGoogleAuth {
  private readonly googleLoginsByUser = new Map<number, ActiveGoogleLogin>();
  private readonly googleLoginsByState = new Map<string, ActiveGoogleLogin>();

  constructor(
    private readonly gateway: TelegramUI,
    private readonly config: Pick<TandoorConfig,
      | "googleOAuthWebClientFile"
      | "googleOAuthRedirectUri"
    >,
    private readonly connectWorker: ConnectWorker,
    private readonly logins: TelegramLoginCoordinator,
    private readonly recovery: TelegramSignInRecovery,
  ) {}

  callbackHandlers(): OAuthCallbackOptions<ActiveGoogleLogin>["google"] {
    return {
      getLoginByState: (state) => this.googleLoginsByState.get(state),
      completeLogin: (login, authUrl) => this.completeGoogleLogin(login, authUrl),
      expireLogin: (login) => this.expireGoogleLogin(login),
    };
  }

  private button(text: string, action: GoogleAction) {
    return this.gateway.pickerButton(text, async (identity, messageId) => {
      switch (action.type) {
        case "show_google_logout_accounts": await this.showGoogleLogoutAccounts(identity, messageId); return;
        case "select_google_logout_account": await this.showGoogleLogoutConfirmation(identity, action.email, messageId); return;
        case "execute_google_logout": await this.executeGoogleLogout(identity, action.email, messageId); return;
        case "cancel_google_login": {
          const login = this.googleLoginsByUser.get(identity.senderId);
          if (
            login?.flowId === action.flowId &&
            login.authChatId === identity.chatId
          ) {
            await this.cancelGoogleLogin(login);
          }
        }
      }
    });
  }

  async stop(): Promise<void> {
    await Promise.all([...this.googleLoginsByUser.values()].map((login) => this.cancelGoogleLogin(login)));
  }

  private async completeGoogleLogin(
    login: ActiveGoogleLogin,
    authUrl: string,
  ): Promise<GoogleLoginCompletionResult> {
    if (login.expiring || login.state.status !== "awaiting_callback") return "failed";
    const callbackState = login.state;
    login.state = { ...callbackState, status: "completing" };
    await this.updateGoogleLoginStatus(login, "Checking Google Sign In…");
    try {
      const result = await unary(
        login.worker,
        "completeGoogleLogin",
        { sessionId: callbackState.sessionId, authUrl },
      );
      if (this.googleLoginsByUser.get(login.userId) !== login) return "failed";
      if (!result.accepted) {
        login.state = {
          status: "awaiting_callback",
          sessionId: callbackState.sessionId,
          email: callbackState.email,
          authUrl: callbackState.authUrl,
          oauthState: callbackState.oauthState,
          expiresAt: callbackState.expiresAt,
        };
        this.scheduleExpiry(login, callbackState.expiresAt);
        const friendlyError = /no refresh token received/i.test(result.error)
          ? "Google didn't finish connecting your account. Please try again and approve the access Google asks you about."
          : "Tandoor couldn't finish connecting your Google account. Please try again.";
        await this.updateGoogleLoginStatus(
          login,
          [
            "Google Sign In Could Not Be Completed.",
            "",
            friendlyError,
            "",
            "To start over, use /cancel_google_login and then /login_google.",
          ].join("\n"),
          this.googleCancelMarkup(login),
        );
        return "failed";
      }
      this.removeGoogleLogin(login);
      await replaceSignInMessage(
        this.gateway.bot.api, login.authChatId, login.statusMessageId,
        [
          "Google Account Connected",
          "",
          `Account: ${callbackState.email}`,
          "",
          "You can connect another account by running /login_google again.",
        ].join("\n"),
      );
      return "success";
    } catch {
      if (this.googleLoginsByUser.get(login.userId) === login) {
        login.state = { ...callbackState, retryAuthUrl: authUrl };
        this.scheduleExpiry(login, callbackState.expiresAt);
        await this.updateGoogleLoginStatus(
          login,
          [
            "Tandoor Could Not Confirm The Google Sign In Result.",
            "",
            "Google may still be finishing the connection. Open the same sign-in link again to check the result before starting over.",
          ].join("\n"),
          this.googleCancelMarkup(login),
        );
      }
      return "processing";
    }
  }

  private removeGoogleLogin(login: ActiveGoogleLogin): void {
    clearTimeout(login.expiryTimer);
    if (this.googleLoginsByUser.get(login.userId) === login) {
      this.googleLoginsByUser.delete(login.userId);
      login.release();
    }
    if (
      "sessionId" in login.state &&
      this.googleLoginsByState.get(login.state.oauthState) === login
    ) {
      this.googleLoginsByState.delete(login.state.oauthState);
    }
  }

  private scheduleExpiry(login: ActiveGoogleLogin, deadline: number): void {
    clearTimeout(login.expiryTimer);
    login.expiryTimer = setTimeout(() => { void this.expireGoogleLogin(login).catch(() => undefined); },
      Math.max(0, deadline - Date.now()));
    login.expiryTimer.unref?.();
  }

  private expireGoogleLogin(login: ActiveGoogleLogin): Promise<GoogleLoginExpiryResult> {
    if (login.expiring) return login.expiring;
    const expiration = this.finishExpiredLogin(login).finally(() => { delete login.expiring; });
    login.expiring = expiration;
    return expiration;
  }

  private async finishExpiredLogin(login: ActiveGoogleLogin): Promise<GoogleLoginExpiryResult> {
    if (this.googleLoginsByUser.get(login.userId) !== login) return "failed";
    const state = login.state;
    if (state.status === "starting" || state.status === "completing") return "processing";
    if (state.status === "awaiting_callback") {
      let result: GoogleLoginCancelResponse;
      try {
        result = await unary(
          login.worker,
          "cancelGoogleLogin",
          { sessionId: state.sessionId },
          { timeoutMs: 8_000 },
        );
      } catch {
        if (this.googleLoginsByUser.get(login.userId) !== login) return "failed";
        await this.updateGoogleLoginStatus(
          login,
          "Your Google sign-in timed out. I’m checking whether it finished before sending another link.",
        );
        this.scheduleExpiry(login, Date.now() + 15_000);
        return "processing";
      }
      if (result.status === "completing") {
        await this.updateGoogleLoginStatus(login, "Google Sign In Is Finishing. Check Telegram for the final result.");
        return "processing";
      }
      if (result.status === "completed") {
        this.removeGoogleLogin(login);
        await replaceSignInMessage(
          this.gateway.bot.api, login.authChatId, login.statusMessageId,
          `Google Account Connected\n\nAccount: ${state.email}`,
        );
        return "success";
      }
    }
    this.removeGoogleLogin(login);
    await this.offerGoogleRetry(login, state.status === "awaiting_callback" ? state.email : undefined);
    return "failed";
  }

  private async offerGoogleRetry(login: ActiveGoogleLogin, email: string | undefined): Promise<void> {
    const identity: TelegramMessageIdentity = { senderId: login.userId, chatId: login.authChatId, chatType: "private" };
    await this.recovery.show(identity, "google", login.statusMessageId, "Your Google sign-in timed out.", async () => {
      const worker = await this.connectWorker({ kind: "user", id: String(login.userId) });
      const outcome = await this.beginGoogleLoginPrompt(identity, worker, email);
      if (outcome === "unconfirmed") throw new SignInMessageNotConfirmed("Check below for a new Google sign-in message.");
      return outcome;
    });
  }

  private async listGoogleAccounts(worker: WorkerClient): Promise<string[]> {
    const result = await unary(worker, "listGoogleAccounts", {});
    if (!result.accepted) throw new Error(result.error || "Could not list Google accounts.");
    return result.emails;
  }

  async showGoogleLogoutAccounts(
    identity: TelegramMessageIdentity,
    messageId?: number,
    updateDraft?: UpdateCommandDraft,
  ): Promise<void> {
    const show = async (text: string, markup: InlineKeyboardMarkup) => {
      await updateDraft?.(text);
      await this.gateway.sendOrEditPicker(identity, messageId, text, markup);
    };
    let accounts: string[];
    try {
      const worker = await this.connectWorker({ kind: "user", id: String(identity.senderId) });
      accounts = await this.listGoogleAccounts(worker);
    } catch {
      await show(
        "I couldn't check the connected Google accounts. Please try again.",
        {
          inline_keyboard: [
            [this.button("Try Again", { type: "show_google_logout_accounts" })],
          ],
        },
      );
      return;
    }

    if (accounts.length === 0) {
      await show(
        "No Google accounts are connected.\n\nUse /login_google to connect one.",
        { inline_keyboard: [] },
      );
      return;
    }

    const rows = accounts.map((email) => [
      this.button(googleAccountButtonLabel(email), {
        type: "select_google_logout_account",
        email,
      }),
    ]);
    rows.push([this.button("Refresh", { type: "show_google_logout_accounts" })]);
    await show("Choose the Google account to disconnect.", { inline_keyboard: rows });
  }

  async showGoogleLogoutConfirmation(
    identity: TelegramMessageIdentity,
    email: string,
    messageId: number,
  ): Promise<void> {
    if (!isGoogleAccountEmail(email)) return;
    let accounts: string[];
    try {
      const worker = await this.connectWorker({ kind: "user", id: String(identity.senderId) });
      accounts = await this.listGoogleAccounts(worker);
    } catch {
      await this.gateway.sendOrEditPicker(
        identity,
        messageId,
        "I couldn't check that Google account. Please try again.",
        { inline_keyboard: [[this.button("Back To Accounts", { type: "show_google_logout_accounts" })]] },
      );
      return;
    }
    const connectedEmail = accounts.find((account) => account.toLowerCase() === email.toLowerCase());
    if (!connectedEmail) {
      await this.gateway.sendOrEditPicker(
        identity,
        messageId,
        "That Google account is no longer connected.",
        { inline_keyboard: [[this.button("Back To Accounts", { type: "show_google_logout_accounts" })]] },
      );
      return;
    }
    await this.gateway.sendOrEditPicker(
      identity,
      messageId,
      [
        `Disconnect ${connectedEmail}?`,
        "",
        "Tandoor will forget this saved sign-in and stop using the account in your private chats.",
        "To remove Tandoor's permission in Google too, remove it from your Google Account's third-party connections.",
      ].join("\n"),
      {
        inline_keyboard: [[
          this.button("Disconnect Account", { type: "execute_google_logout", email: connectedEmail }),
          this.button("Cancel", { type: "show_google_logout_accounts" }),
        ]],
      },
    );
  }

  async executeGoogleLogout(
    identity: TelegramMessageIdentity,
    email: string,
    messageId: number,
  ): Promise<void> {
    if (!isGoogleAccountEmail(email)) return;
    let worker: WorkerClient;
    let accounts: string[];
    try {
      worker = await this.connectWorker({ kind: "user", id: String(identity.senderId) });
      accounts = await this.listGoogleAccounts(worker);
    } catch {
      await this.gateway.sendOrEditPicker(
        identity,
        messageId,
        "I couldn't check that Google account. Please try again.",
        { inline_keyboard: [[this.button("Back To Accounts", { type: "show_google_logout_accounts" })]] },
      );
      return;
    }
    const connectedEmail = accounts.find((account) => account.toLowerCase() === email.toLowerCase());
    if (!connectedEmail) {
      await this.gateway.sendOrEditPicker(
        identity,
        messageId,
        "That Google account is no longer connected.",
        { inline_keyboard: [[this.button("Back To Accounts", { type: "show_google_logout_accounts" })]] },
      );
      return;
    }
    try {
      const result = await unary(worker, "disconnectGoogleAccount", { email: connectedEmail });
      if (!result.accepted) throw new Error(result.message || "Could not disconnect Google account.");
    } catch {
      await this.gateway.sendOrEditPicker(
        identity,
        messageId,
        "I couldn't disconnect that Google account. Please try again.",
        { inline_keyboard: [[this.button("Back To Accounts", { type: "show_google_logout_accounts" })]] },
      );
      return;
    }
    await this.gateway.sendOrEditPicker(
      identity,
      messageId,
      `Disconnected ${connectedEmail} from Tandoor.\n\nTo connect it again, use /login_google.`,
      { inline_keyboard: [] },
    );
  }

  async beginGoogleLoginPrompt(
    identity: TelegramMessageIdentity,
    worker: WorkerClient,
    email?: string,
    updateDraft?: UpdateCommandDraft,
  ): Promise<GooglePromptOutcome> {
    const release = this.logins.claim(identity.senderId);
    if (!release) {
      const text = "You already have a login in progress. Finish it or use /cancel_google_login first.";
      await updateDraft?.(text);
      await this.gateway.bot.api.sendMessage(identity.chatId, text);
      return "not_sent";
    }

    this.recovery.forget(identity.senderId, "google");
    const authChatId = identity.chatId;
    const flowId = randomUUID().slice(0, 16);
    const login: ActiveGoogleLogin = {
      flowId, userId: identity.senderId, worker, authChatId,
      state: { status: "awaiting_email" }, release,
    };
    if (email) {
      this.googleLoginsByUser.set(identity.senderId, login);
      const outcome = await this.startGoogleLoginForEmail(login, email);
      if (outcome === "not_sent" && this.googleLoginsByUser.get(login.userId) === login) {
        const state = login.state;
        this.removeGoogleLogin(login);
        if (state.status === "awaiting_callback") {
          await unary(worker, "cancelGoogleLogin", { sessionId: state.sessionId }).catch(() => undefined);
        }
      }
      return outcome;
    }
    const prompt = [
      "Google Sign In",
      "",
      "Send the Google account email address you want to connect.",
      "",
      "You can connect more accounts later by running /login_google again.",
      "",
      "This account will be used in your private chats.",
    ].join("\n");
    await updateDraft?.(prompt);
    const delivery = await this.updateGoogleLoginStatus(login, prompt, this.googleCancelMarkup(login));
    if (delivery === "not_sent") {
      release();
      await this.gateway.bot.api.sendMessage(
        identity.chatId,
        "I cannot message you privately yet. Open this bot's private chat and send /start, then try /login_google again.",
      ).catch(() => undefined);
      return delivery;
    }

    this.googleLoginsByUser.set(identity.senderId, login);
    this.scheduleExpiry(login, Date.now() + GOOGLE_PROMPT_MS);
    return delivery === "sent" ? "email_requested" : delivery;
  }

  async handleGoogleLoginReply(ctx: Context, identity: TelegramMessageIdentity): Promise<boolean> {
    if (identity.chatType !== "private") return false;
    const login = this.googleLoginsByUser.get(identity.senderId);
    if (!login || identity.chatId !== login.authChatId) return false;

    const text = messageText(ctx).trim();
    const command = parseCommand(text, this.gateway.bot.botInfo.username);
    if (command?.name === "cancel_google_login") {
      await this.cancelGoogleLogin(login);
      return true;
    }
    if (command) {
      await this.gateway.reply(
        ctx,
        identity,
        "Google sign in is waiting for your account email or the full callback URL. Use /cancel_google_login to stop.",
      );
      return true;
    }
    if (!text) {
      await this.gateway.reply(ctx, identity, "Please send the requested Google sign in information, or use /cancel_google_login.");
      return true;
    }

    if (login.state.status === "starting" || login.state.status === "completing") {
      await this.gateway.reply(ctx, identity, "Google is processing your request. Please wait a moment.");
      return true;
    }

    if (login.state.status === "awaiting_email") {
      const stopTyping = startTyping(this.gateway, identity.chatId);
      try {
        await this.startGoogleLoginForEmail(login, text, ctx.message?.message_id);
      } finally {
        stopTyping();
      }
      return true;
    }

    const callbackState = login.state;
    if (Date.now() >= callbackState.expiresAt) {
      await this.expireGoogleLogin(login);
      return true;
    }
    if (!isGoogleCallbackUrl(text)) {
      await this.gateway.reply(
        ctx,
        identity,
        "That does not look like the full Google callback URL. Copy the complete URL from your browser's address bar and send it here.",
      );
      return true;
    }
    await this.completeGoogleLogin(login, text);
    await ctx.api.deleteMessage(identity.chatId, ctx.message!.message_id).catch(() => false);
    return true;
  }

  private async startGoogleLoginForEmail(login: ActiveGoogleLogin, email: string, draftId?: number): Promise<GooglePromptOutcome> {
    const current = () => this.googleLoginsByUser.get(login.userId) === login;
    clearTimeout(login.expiryTimer);
    login.state = { status: "starting" };
    const updateDraft = draftId === undefined
      ? undefined
      : await startCommandDraft(this.gateway, login.authChatId, draftId);
    if (!current()) return "not_sent";

    const askForEmailAgain = async (reason: string): Promise<GooglePromptOutcome> => {
      const text = `${reason}\n\nSend the Google account email address again, or use /cancel_google_login.`;
      await updateDraft?.(text);
      if (!current()) return "not_sent";
      login.state = { status: "awaiting_email" };
      this.scheduleExpiry(login, Date.now() + GOOGLE_PROMPT_MS);
      const delivery = await this.updateGoogleLoginStatus(
        login, text,
        this.googleCancelMarkup(login),
      );
      return delivery === "sent" ? "email_requested" : delivery;
    };
    let response: GoogleLoginStartResponse;
    try {
      response = await unary(login.worker, "startGoogleLogin", { email });
    } catch {
      return askForEmailAgain("Could not start Google sign-in.");
    }
    if (!current()) {
      if (response.sessionId) {
        await unary(login.worker, "cancelGoogleLogin", { sessionId: response.sessionId }).catch(() => undefined);
      }
      return "not_sent";
    }
    if (!response.accepted || !response.sessionId || !response.authUrl) {
      return askForEmailAgain(response.error || "Could not start Google sign-in.");
    }
    const authUrl = URL.parse(response.authUrl);
    const oauthState = authUrl?.protocol === "https:" && authUrl.hostname === "accounts.google.com"
      ? authUrl.searchParams.get("state") : null;
    if (!oauthState || oauthState.length > 1_024 || this.googleLoginsByState.has(oauthState)) {
      await unary(login.worker, "cancelGoogleLogin", { sessionId: response.sessionId }).catch(() => undefined);
      return askForEmailAgain("Google returned an invalid sign-in link.");
    }
    login.state = {
      status: "awaiting_callback", sessionId: response.sessionId, email: response.email,
      authUrl: response.authUrl, oauthState, expiresAt: Date.now() + GOOGLE_PROMPT_MS,
    };
    this.googleLoginsByState.set(oauthState, login);
    this.scheduleExpiry(login, login.state.expiresAt);
    const browserAuthLink = new URL(GOOGLE_OAUTH_OPEN_PATH, this.config.googleOAuthRedirectUri);
    browserAuthLink.searchParams.set("state", oauthState);
    const copyLink = browserAuthLink.toString();
    const copyLinkAvailable = copyLink.length <= 256;
    const handoffButtons: InlineKeyboardButton[][] = [
      [{ text: "Open Google Sign In", url: copyLink }],
      ...(copyLinkAvailable ? [[{ text: "Copy Link", copy_text: { text: copyLink } }]] : []),
      ...this.googleCancelMarkup(login).inline_keyboard,
    ];
    // The email is a new turn. Keep subsequent status edits on the new sign-in card.
    const promptId = login.statusMessageId;
    const text = [
      `Connect ${response.email} To Tandoor`,
      "",
      "Tap Open Google Sign In below to continue.",
      "",
      ...(copyLinkAvailable
        ? ["If Google isn't signed in there, tap Copy Link and paste it into your browser."]
        : []),
      "",
      "Please finish sign-in within 9 minutes.",
      "",
      "After you approve access, Google should return you to Tandoor automatically.",
      "",
      "If the return page has a problem, copy its address and send it here. Tandoor will delete that message after using it.",
    ].join("\n");
    await updateDraft?.(text);
    if (!current()) return "not_sent";
    const delivery = await this.updateGoogleLoginStatus(login, text, { inline_keyboard: handoffButtons }, "new");
    if (promptId !== undefined && delivery === "sent") {
      // The new card already owns cancellation; clearing the old keyboard is best effort.
      void withTelegramDeadline((signal) =>
        this.gateway.bot.api.editMessageReplyMarkup(login.authChatId, promptId, {}, signal),
      ).catch(() => undefined);
    }
    return delivery;
  }

  private googleCancelMarkup(login: ActiveGoogleLogin): InlineKeyboardMarkup {
    return {
      inline_keyboard: [[this.button("Cancel Login", { type: "cancel_google_login", flowId: login.flowId })]],
    };
  }

  private async updateGoogleLoginStatus(
    login: ActiveGoogleLogin,
    text: string,
    replyMarkup?: InlineKeyboardMarkup,
    mode: "update" | "new" = "update",
  ): Promise<MessageDelivery> {
    try {
      const messageId = mode === "new" ? undefined : login.statusMessageId;
      login.statusMessageId = await publishSignInMessage(this.gateway.bot.api, login.authChatId, messageId,
        text, replyMarkup ?? { inline_keyboard: [] });
      return "sent";
    } catch (error) {
      return error instanceof SignInMessageNotConfirmed || classifyTelegramSendFailure(error).kind === "unconfirmed"
        ? "unconfirmed" : "not_sent";
    }
  }

  async cancelGoogleLogin(login: ActiveGoogleLogin): Promise<void> {
    if (login.expiring) {
      await login.expiring;
      return;
    }
    const state = login.state;
    if (state.status === "completing") {
      await this.updateGoogleLoginStatus(
        login,
        "Google Sign In Is Finishing.\n\nCancellation is no longer available. Tandoor will report whether the account connected.",
      );
      return;
    }
    if (state.status === "awaiting_callback") {
      let result: GoogleLoginCancelResponse;
      try {
        result = await unary(
          login.worker,
          "cancelGoogleLogin",
          { sessionId: state.sessionId },
        );
      } catch {
        await this.updateGoogleLoginStatus(
          login,
      "Tandoor could not confirm cancellation. The sign-in may still be active; check Telegram or try /cancel_google_login again.",
          this.googleCancelMarkup(login),
        );
        return;
      }
      if (result.status === "completing") {
        await this.updateGoogleLoginStatus(
          login,
          "Google Sign In Is Finishing.\n\nCancellation is no longer available. Tandoor will report whether the account connected.",
        );
        return;
      }
      if (result.status === "completed") {
        this.removeGoogleLogin(login);
        await replaceSignInMessage(
          this.gateway.bot.api, login.authChatId, login.statusMessageId,
          `Google Account Connected\n\nAccount: ${state.email}`,
        );
        return;
      }
      if (result.status === "inactive") {
        this.removeGoogleLogin(login);
        await this.offerGoogleRetry(login, state.email);
        return;
      }
    }
    this.removeGoogleLogin(login);
    await this.updateGoogleLoginStatus(login, "Google Sign In Cancelled.");
  }
}
