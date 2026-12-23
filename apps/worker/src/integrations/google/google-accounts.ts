import { randomUUID } from "node:crypto";
import type { GoogleLoginCancelStatus } from "@tandoor/protocol";
import type { WorkerConfig } from "../../config.js";
import {
  completeGoogleOAuthLogin,
  disconnectGoogleAccount,
  listGoogleAccounts,
  startGoogleOAuthLogin,
  validateGoogleEmail,
  type GogExecutionOptions,
} from "./gog.js";

type LoginState =
  | { status: "idle" }
  | { status: "starting" }
  | { status: "awaiting_callback"; id: string; email: string; expiresAt: number }
  | { status: "completing"; id: string; completion: Promise<void> }
  | { status: "completed"; id: string };

export class GoogleAccounts {
  private login: LoginState = { status: "idle" };

  constructor(
    private readonly config: Pick<WorkerConfig, "gogKeyringPassword" | "googleOAuthRedirectUri" | "googleOAuthWebClientFile">,
    private readonly workspace: string,
  ) {}

  async startGoogleLogin(emailValue: string): Promise<{
    sessionId: string;
    email: string;
    authUrl: string;
  }> {
    const login = this.currentLogin();
    if (login.status !== "idle" && login.status !== "completed") {
      throw new Error("A Google account login is already in progress in this worker.");
    }
    this.login = { status: "starting" };
    try {
      const email = validateGoogleEmail(emailValue);
      const result = await startGoogleOAuthLogin(email, {
        ...this.gogOptions,
        googleOAuthRedirectUri: this.config.googleOAuthRedirectUri,
        ...(this.config.googleOAuthWebClientFile
          ? { googleOAuthWebClientFile: this.config.googleOAuthWebClientFile }
          : {}),
      });
      const sessionId = randomUUID();
      this.login = {
        id: sessionId,
        email,
        // Gog's remote OAuth state expires after ten minutes. Keep a small
        // buffer so Tandoor does not tell a user the session is still valid
        // after Gog has discarded its verifier.
        expiresAt: Date.now() + 9 * 60_000,
        status: "awaiting_callback",
      };
      return { sessionId, email, authUrl: result.authUrl };
    } catch (error) {
      this.login = { status: "idle" };
      throw error;
    }
  }

  async completeGoogleLogin(sessionId: string, authUrl: string): Promise<void> {
    const login = this.currentLogin();
    if (!("id" in login) || login.id !== sessionId) {
      throw new Error("This Google sign in is no longer active. Start again with /login_google.");
    }
    if (login.status === "completed") return;
    if (login.status === "completing") return login.completion;

    const completion = completeGoogleOAuthLogin(login.email, authUrl, {
      ...this.gogOptions,
      googleOAuthRedirectUri: this.config.googleOAuthRedirectUri,
    });
    this.login = { status: "completing", id: sessionId, completion };
    try {
      await completion;
      this.login = { status: "completed", id: sessionId };
    } catch (error) {
      // Retrying a failed callback must not extend the original deadline.
      this.login = login;
      throw error;
    }
  }

  cancelGoogleLogin(sessionId: string): GoogleLoginCancelStatus {
    const login = this.currentLogin();
    if (!("id" in login) || login.id !== sessionId) return "inactive";
    if (login.status !== "awaiting_callback") return login.status;
    this.login = { status: "idle" };
    return "cancelled";
  }

  private currentLogin(): LoginState {
    if (this.login.status === "awaiting_callback" && Date.now() > this.login.expiresAt) {
      this.login = { status: "idle" };
    }
    return this.login;
  }

  listGoogleAccounts(): Promise<string[]> {
    return listGoogleAccounts(this.gogOptions);
  }

  disconnectGoogleAccount(email: string): Promise<void> {
    return disconnectGoogleAccount(email, this.gogOptions);
  }

  private get gogOptions(): GogExecutionOptions {
    return { workspace: this.workspace, keyringPassword: this.config.gogKeyringPassword };
  }
}
