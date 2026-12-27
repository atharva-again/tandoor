import { Kernel } from "@onkernel/sdk";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { type BROWSER_OPERATIONS, BROWSER_DOWNLOAD_DIR, BROWSER_DOWNLOAD_ID, BROWSER_FILE_LIMIT, browserRecord, parseBrowserLease, type BrowserAppStart, type BrowserAppStatus, type BrowserHandoffFinish, type BrowserLease } from "@tandoor/shared/browser-contract";
import type { TandoorConfig } from "@tandoor/shared/config";
import type { IntegrationHandler } from "../integrations/integration-routing.js";
import { SCHEDULED_REQUEST_PREFIX } from "@tandoor/shared/scheduling-contract";
import { conversationKey, type WorkerScope } from "@tandoor/shared/scope";
import { BrowserAuthStore, canRetrySignIn, type BrowserAccount, type BrowserSignIn } from "./browser-auth-store.js";
import { browserWorkspace, publicBrowserUrl } from "./browser-policy.js";
import { safeBrowserFilename } from "@tandoor/shared/browser-filename";
import { browserSignInCopy } from "./browser-sign-in-copy.js";
import { publishSignInMessage, replaceSignInMessage, retireSignInMessage, SignInMessageNotConfirmed, signInRetryText } from "../telegram/sign-in-recovery.js";
import type { TelegramUI } from "../telegram/ui.js";

const BROWSER_IDLE_MS = 5 * 60_000;
const OFFER_MS = 5 * 60_000;
const AUTH_BACKGROUND_TIMEOUT_MS = 5_000;
const SESSION_LIMIT = 12;
const USER_LIMIT = 2;
const token = () => randomUUID().replaceAll("-", "");

type Session = {
  lease: BrowserLease; id: string; owner: string; task: string; origin: string; host: string;
  expires: number; handoff?: Handoff;
};
type ClosingSession = { session: Session; until: number; handoffId?: string };
type Handoff = { id: string; expires: number; started: boolean };
type EnqueueHandoff = (owner: string, id: string, text: string) => Promise<void>;
type ManagedAuthState = Awaited<ReturnType<Kernel["auth"]["connections"]["retrieve"]>>;

export class BrowserSignInCapacity extends Error {
  constructor() { super("All website sign-in slots are in use. Return to Telegram and tap Try Again in a few minutes."); }
}

function signInCapacity(error: unknown): boolean {
  if (!(error instanceof Kernel.APIError) || error.status !== 403) return false;
  const payload = error.error as { code?: string; error?: { code?: string } } | undefined;
  return (payload?.code ?? payload?.error?.code) === "insufficient_plan";
}

function str(value: unknown, limit = 2_048): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new Error("The browser request contains an invalid value.");
  }
  return value;
}
/** Gateway owns the Kernel account, browser sessions, and user-granted authority. */
export class BrowserService {
  private readonly sessions = new Map<string, Session>();
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly dropping = new Map<string, ClosingSession>();
  private creating = 0;
  private authClosed = false;
  private timer?: NodeJS.Timeout;
  private polling: Promise<void> | undefined;
  private nextSweep = 0;
  private stopped = false;

  private constructor(
    private readonly config: Pick<TandoorConfig, "dataDir" | "allowedUserIds">, readonly origin: string,
    private readonly kernel: Kernel,
    private readonly ui: TelegramUI, private readonly auth: BrowserAuthStore,
  ) {}

  static async open(config: TandoorConfig, ui: TelegramUI) {
    if (!config.browser) return undefined;
    const auth = await BrowserAuthStore.open(config.dataDir);
    const kernel = new Kernel({ apiKey: config.browser.apiKey, maxRetries: 0, timeout: 32_000 });
    return new BrowserService(config, config.browser.origin, kernel, ui, auth);
  }

  start(enqueueHandoff: EnqueueHandoff) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.polling || this.stopped) return;
      this.polling = this.poll(enqueueHandoff).catch(() => undefined).finally(() => { this.polling = undefined; });
    }, 4_000);
    this.timer.unref();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.polling;
    await Promise.allSettled([...this.operations.values()]);
    await Promise.allSettled([...this.sessions.values()].map((session) => this.close(session)));
    await Promise.allSettled([...this.dropping.values()].map((closing) => this.confirmClose(closing)));
    this.authClosed = true;
    this.auth.close();
  }

  readonly handlers = {
    open: this.operation(({ scope, task, input, signal }) =>
      this.openSession(scope.id, task, str(input.url), input.allowHosts, signal)),
    access: this.operation(({ session }) => session().lease),
    save_download: this.operation(({ scope, session, input, signal }) => this.saveDownload(scope, session(), input, signal)),
    request_user: this.operation(({ session, input }) => this.requestUser(session(), input)),
  } satisfies Record<typeof BROWSER_OPERATIONS[number], IntegrationHandler>;

  private operation(run: (args: {
    scope: WorkerScope;
    task: string;
    input: Record<string, unknown>;
    signal: AbortSignal;
    session: () => Session;
  }) => BrowserLease | Promise<object>): IntegrationHandler {
    return async (scope, request, signal) => {
      const owner = scope.id;
      const userId = Number(owner);
      if (!this.allowed(owner) || request.conversationKey !== conversationKey({ chatId: userId, senderId: userId, chatType: "private" })) {
        throw new Error("This worker does not own that browser conversation.");
      }
      const input = browserRecord(request.payload);
      const task = str(input.task, 180);
      return this.exclusive(owner, async () => {
        try {
          signal.throwIfAborted();
          if (this.hasPrompt(owner, task) || this.hasHandoff(owner, task)) {
            throw new Error("This browser task is paused until the user responds.");
          }
          const session = () => this.session(owner, task, str(input.browser, 80));
          return JSON.stringify(await run({ scope, task, input, signal, session }));
        } catch (error) {
          if (error instanceof Kernel.APIError) {
            if (error.status === 404 || error.status === 410) throw new Error("The browser or sign-in has expired. Open a fresh browser.");
            if (error.status === 429) throw new Error("The shared browser service is busy. Try again shortly.");
            throw new Error("Tandoor couldn’t complete the browser request.");
          }
          if (error instanceof Error && "code" in error) throw new Error("The browser could not access the requested file or service.");
          throw error;
        }
      });
    };
  }

  async startApp(owner: string, id: string): Promise<BrowserAppStart> {
    return this.exclusive(owner, async () => {
      if (!this.allowed(owner)) throw new Error("This request is not available.");
      const pending = this.handoff(owner, id);
      if (pending && !pending.handoff.started && pending.handoff.expires > Date.now()) {
        const { session, handoff } = pending;
        const view = await this.kernel.browsers.liveView.create(session.id, { scope: "control", ttl_seconds: 180 });
        const url = new URL(view.url);
        if (url.protocol !== "https:" || !/(^|\.)(onkernel\.com|kernel\.sh)$/.test(url.hostname)) {
          throw new Error("The browser view could not be verified.");
        }
        handoff.started = true;
        handoff.expires = Date.now() + 180_000;
        session.expires = Math.max(session.expires, handoff.expires);
        return { kind: "handoff", host: session.host, url: url.toString() };
      }
      const login = this.auth.signIn(id);
      if (!login || login.owner !== owner) throw new Error("This sign-in link was already used or has expired.");
      if (login.state === "connected") return { kind: "connected" };
      if (!this.auth.claim(id)) throw new Error("This sign-in link was already used or has expired.");
      try {
        await publicBrowserUrl(`https://${login.host}`);
        const account = this.auth.ensureAccount(owner, login.host);
        if (account.disconnecting) throw new Error("Finish disconnecting this site before signing in again.");
        const connection = await this.ensureConnection(account);
        const flow = await this.kernel.auth.connections.login(connection, { record_session: false });
        const expires = Date.parse(flow.flow_expires_at);
        if (!Number.isFinite(expires) ||
          !this.auth.wait(id, flow.flow_expires_at, Math.min(expires, Date.now() + 20 * 60_000), flow.flow_type)) {
          throw new Error("The sign-in page couldn’t be opened.");
        }
        return flow.handoff_code
          ? { kind: "login", host: login.host, sessionId: flow.id, code: flow.handoff_code }
          : { kind: "login_wait", host: login.host };
      } catch (error) {
        const capacity = signInCapacity(error);
        this.auth.setState(id, "starting", capacity ? "capacity" : "failed");
        if (capacity) throw new BrowserSignInCapacity();
        throw new Error("Could not start sign-in. Return to Telegram and request a fresh sign-in.");
      }
    });
  }

  appStatus(owner: string, id: string): BrowserAppStatus["state"] {
    if (!this.allowed(owner)) return "unavailable";
    const login = this.auth.signIn(id);
    if (login?.owner !== owner) return "unavailable";
    return login.state === "offered" && login.deadline <= Date.now() ? "expired_link" : login.state;
  }

  signInRetryTargets(owner: string): { target: string; state: "retryable" | "pending" }[] {
    if (!this.allowed(owner)) return [];
    this.auth.expireUnopened(Date.now(), owner);
    const pending = this.auth.pending(owner);
    return [
      ...(pending ? [{ target: pending.host, state: "pending" as const }] : []),
      ...this.auth.retryCandidates(owner).map(({host}) => ({ target: host, state: "retryable" as const })),
    ];
  }

  async retrySignIn(owner: string, id: string, messageId: number): Promise<string | undefined> {
    const retry = await this.retryStoredSignIn(owner, (login) => login.id === id && login.message_id === messageId);
    if (retry === "presented") return;
    if (retry === "unconfirmed") return "Check below for a new sign-in message before trying again.";
    if (retry === "not_sent") return "I couldn’t send a new link. Tap Try Again in a moment.";
    if (retry === "pending") return "There’s already a sign-in in progress. Use the latest message.";
    const old = this.auth.signIn(id);
    if (old?.owner === owner && old.message_id === messageId) {
      if (old.state === "connected") return `You’re already signed in to ${old.host}.`;
      if (old.state === "replaced") return "Check the latest sign-in message in this chat.";
    }
    return "This sign-in button is no longer active.";
  }

  retryWebsiteForWorker(owner: string, host: string) {
    return this.retryStoredSignIn(owner, (login) => login.host === host);
  }

  private async retryStoredSignIn(owner: string, matches: (login: BrowserSignIn) => boolean):
    Promise<"presented" | "unconfirmed" | "pending" | "not_found" | "not_sent"> {
    return this.exclusive(owner, async () => {
      if (!this.allowed(owner)) return "not_found";
      this.auth.expireUnopened(Date.now(), owner);
      const login = this.auth.retryCandidates(owner).find(matches);
      if (!login || this.auth.account(owner, login.host)?.disconnecting) return "not_found";
      if (this.auth.pending(owner)) return "pending";
      const next = this.auth.retry(login, token(), Date.now() + OFFER_MS);
      if (!next) return "not_found";
      // Persist the replacement before sending, but never auto-replay an uncertain new message.
      try { await this.publishLogin(next); }
      catch (error) {
        if (error instanceof SignInMessageNotConfirmed) return "unconfirmed";
        this.auth.restoreRetry(login, next.id);
        return "not_sent";
      }
      void retireSignInMessage(this.ui.bot.api, Number(owner), login.message_id ?? undefined,
        `That sign-in link for ${login.host} no longer works. I sent a new one below. Tap Sign In on the new message.`);
      return "presented";
    });
  }

  async completeHandoff(owner: string, id: string): Promise<BrowserHandoffFinish> {
    return this.exclusive(owner, async () => {
      const pending = this.handoff(owner, id);
      if (!pending || !pending.handoff.started || pending.handoff.expires <= Date.now() ||
          !this.allowed(owner)) throw new Error("This browser handoff is no longer active.");
      const { session } = pending;
      this.auth.stage(id, owner, `Tandoor browser event for ${session.host}: The user tapped Done, but closure of the control browser could not be confirmed. Tell the user what could not be confirmed. Do not assume the site action succeeded or repeat it automatically.`);
      return { state: await this.close(session, id) ? "closed" : "closing" };
    });
  }

  async disconnect(owner: string, hostValue: string): Promise<string> {
    return this.exclusive(owner, async () => {
      if (!this.allowed(owner)) throw new Error("This browser account is not available.");
      if (!hostValue) {
        const accounts = this.auth.accounts(owner).map(({host}) => host).slice(0, 40);
        return accounts.length ? `Website accounts:\n${accounts.join("\n")}\n\nUse /browser_disconnect example.com to remove an account.` :
          "There are no website accounts to disconnect.";
      }
      const host = str(hostValue, 253).toLowerCase();
      const account = this.auth.account(owner, host);
      if (!account) return this.auth.cancel(owner, host)
        ? `Cancelled sign-in to ${host}. No website account is saved.`
        : `No website account is saved for ${host}.`;
      this.auth.beginDisconnect(owner, host);
      this.auth.cancel(owner, host);
      try {
        const sessions = new Set([...this.sessions.values(), ...[...this.dropping.values()].map(({session}) => session)]);
        for (const session of sessions) if (session.owner === owner && session.host === host) {
          if (!await this.close(session)) throw new Error("Browser closure could not be confirmed.");
        }
        const connection = account.connection ?? await this.findConnection(account);
        const data = connection ? await this.ignoreMissing(() => this.kernel.auth.connections.retrieve(connection)) : undefined;
        if (data?.browser_session_id) await this.ignoreMissing(() => this.kernel.browsers.deleteByID(data.browser_session_id!));
        const credential = data?.credential && "name" in data.credential ? data.credential.name : account.credential;
        if (credential) this.auth.setCredential(owner, host, credential);
        if (connection) await this.ignoreMissing(() => this.kernel.auth.connections.delete(connection));
        const credentials = new Set(this.auth.previousCredentials(account.profile));
        if (credential) credentials.add(credential);
        for (const name of credentials) await this.ignoreMissing(() => this.kernel.credentials.delete(name));
        await this.ignoreMissing(() => this.kernel.profiles.delete(account.profile));
        this.auth.forgetPreviousCredentials(account.profile);
        this.auth.deleteAccount(owner, host);
        return `Disconnected ${host}. Tandoor removed the saved sign-in and browser profile.`;
      } catch {
        throw new Error("Tandoor won’t use this sign-in again, but couldn’t finish removing it. Try disconnecting again.");
      }
    });
  }

  async finish(owner: string, task: string) {
    if (!this.allowed(owner)) return;
    await this.exclusive(owner, async () => {
      for (const session of [...this.sessions.values()]) {
        if (session.owner === owner && session.task === task && !session.handoff) await this.close(session);
      }
    });
  }

  hasPrompt(owner: string, task: string): boolean {
    return !this.authClosed && this.auth.hasPrompt(owner, task);
  }

  async cancel(owner: string, task?: string) {
    await this.exclusive(owner, async () => {
      if (!task) this.auth.cancelOutbox(owner);
      for (const session of [...this.sessions.values()]) {
        if (session.owner === owner && (!task || session.task === task)) await this.close(session);
      }
    });
  }

  private allowed(owner: string) { return /^\d{1,16}$/.test(owner) && Number.isSafeInteger(Number(owner)) && this.config.allowedUserIds.has(owner); }

  private handoff(owner: string, id: string) {
    for (const session of this.sessions.values()) {
      if (session.owner === owner && session.handoff?.id === id) return { session, handoff: session.handoff };
    }
  }

  private hasHandoff(owner: string, task?: string): boolean {
    return [...this.sessions.values()].some((session) =>
      session.owner === owner && (task === undefined || session.task === task) &&
      session.handoff !== undefined && session.handoff.expires > Date.now());
  }

  private async exclusive<T>(owner: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(owner);
    const operation = (async () => {
      await previous?.catch(() => undefined);
      if (this.stopped) throw new Error("Tandoor is stopping its browser service.");
      return fn();
    })();
    this.operations.set(owner, operation);
    try { return await operation; }
    finally { if (this.operations.get(owner) === operation) this.operations.delete(owner); }
  }

  private session(owner: string, task: string, handle: string): Session {
    const session = this.sessions.get(handle);
    if (!session || session.owner !== owner || session.task !== task || session.expires <= Date.now()) {
      throw new Error("This browser is unavailable for the current task. Open a new browser.");
    }
    if (session.handoff) throw new Error("The browser is paused for the user's response.");
    session.expires = Date.now() + BROWSER_IDLE_MS;
    return session;
  }

  private close(session: Session, handoffId?: string): Promise<boolean> {
    this.sessions.delete(session.lease.browser);
    delete session.handoff;
    const closing = this.dropping.get(session.id) ?? {
      session, until: Date.now() + BROWSER_IDLE_MS, ...(handoffId ? { handoffId } : {}),
    };
    this.dropping.set(session.id, closing);
    return this.confirmClose(closing);
  }

  private async confirmClose(closing: ClosingSession): Promise<boolean> {
    try {
      await this.ignoreMissing(() => this.kernel.browsers.deleteByID(closing.session.id));
    } catch {
      return false;
    }
    this.resolveClose(closing, true);
    return true;
  }

  private resolveClose({session, handoffId}: ClosingSession, confirmed: boolean): void {
    if (handoffId) {
      // Whether deletion succeeded immediately or on retry, publish through the same outbox.
      this.auth.ready(handoffId, confirmed
        ? `Tandoor browser event: The user completed manual browser handoff for ${session.host}. The control browser has been closed. Continue the original task if it can be verified in a new session; do not assume a write succeeded.`
        : undefined);
    }
    this.dropping.delete(session.id);
  }

  private async openSession(owner: string, task: string, value: string, allowHosts: unknown, signal: AbortSignal): Promise<BrowserLease> {
    if (allowHosts !== undefined && (!Array.isArray(allowHosts) || allowHosts.length > 12)) {
      throw new Error("Choose at most 12 additional public hostnames.");
    }
    if (this.sessions.size + this.dropping.size + this.creating >= SESSION_LIMIT ||
        [...this.sessions.values()].filter((session) => session.owner === owner).length >= USER_LIMIT) {
      throw new Error("The shared browser limit is in use. Finish or cancel the other browser task first.");
    }
    this.creating++;
    try {
      const [url, ...hosts] = await Promise.all([
        publicBrowserUrl(value),
        ...(allowHosts ?? []).map(async (entry: unknown) => {
          const host = str(entry, 253).toLowerCase();
          if (!/^[a-z0-9.-]+$/.test(host)) throw new Error("Supply exact public hostnames, not URL patterns.");
          return publicBrowserUrl(`https://${host}`);
        }),
      ]);
      const account = this.auth.account(owner, url.hostname);
      if (account?.disconnecting) throw new Error("This site is being disconnected.");
      const profile = url.protocol === "https:" && account?.profile_ready ? account.profile : undefined;
      signal.throwIfAborted();
      const remote = await this.kernel.browsers.create({
        timeout_seconds: BROWSER_IDLE_MS / 1_000,
        network: { allowed_hosts: [...new Set([url.hostname, ...hosts.map((host) => host.hostname)])], private_hosts: [] },
        ...(profile ? { profile: { name: profile, save_changes: false } } : {}),
      });
      const session: Session = {
        lease: { browser: token(), endpoint: remote.cdp_ws_url, savedProfileAttached: Boolean(profile) },
        id: remote.session_id, owner, task, host: url.hostname, origin: url.origin, expires: Date.now() + BROWSER_IDLE_MS,
      };
      this.sessions.set(session.lease.browser, session);
      try {
        signal.throwIfAborted();
        return parseBrowserLease(session.lease);
      } catch (error) {
        await this.close(session);
        throw error;
      }
    } finally { this.creating--; }
  }

  private async saveDownload(scope: WorkerScope, session: Session, input: Record<string, unknown>, signal: AbortSignal) {
    const id = str(input.id, 36);
    if (!BROWSER_DOWNLOAD_ID.test(id)) throw new Error("Invalid browser download ID.");
    const filename = safeBrowserFilename(typeof input.filename === "string" ? input.filename : "");
    const remotePath = `${BROWSER_DOWNLOAD_DIR}/${id}`;
    try {
      const response = await this.kernel.browsers.fs.readFile(session.id, { path: remotePath }, { signal });
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Browser download is unavailable.");
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > BROWSER_FILE_LIMIT) throw new Error("Browser downloads are limited to 10 MiB.");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      signal.throwIfAborted();
      const root = await browserWorkspace(this.config.dataDir, scope);
      const path = `browser-${token().slice(0, 10)}-${filename}`;
      const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const anchor = `/proc/self/fd/${directory.fd}`;
        if (await realpath(anchor) !== root) throw new Error("The workspace changed.");
        const file = await open(join(anchor, path), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { await file.writeFile(Buffer.concat(chunks, bytes)); }
        finally { await file.close(); }
      } finally { await directory.close(); }
      return { status: "downloaded", path, bytes };
    } finally {
      await this.kernel.browsers.fs.deleteFile(session.id, { path: remotePath }, { timeout: AUTH_BACKGROUND_TIMEOUT_MS })
        .catch(() => undefined);
    }
  }

  private async requestUser(session: Session, input: Record<string, unknown>) {
    const { owner, host, task } = session;
    const action = input.action;
    if (action !== "sign_in" && action !== "take_over") throw new Error("Unknown browser handoff action.");
    if (task.startsWith(SCHEDULED_REQUEST_PREFIX)) {
      throw new Error("Scheduled runs cannot ask the user to sign in or take control. If this blocks a watch check, report it as incomplete and keep any independently verified findings.");
    }
    if (action === "sign_in" && this.auth.pending(owner)) throw new Error("A website sign-in is already waiting for this user.");
    if (action === "take_over" && this.hasHandoff(owner)) throw new Error("A browser handoff is already waiting for this user.");
    const id = token();
    const expires = Date.now() + OFFER_MS;
    if (action === "sign_in") {
      if (!session.origin.startsWith("https:")) throw new Error("Website sign-in requires HTTPS.");
      const login = this.auth.offer(id, owner, host, expires, browserSignInCopy(host, input.purpose));
      try {
        await this.publishLogin(login);
      } catch (error) {
        if (error instanceof SignInMessageNotConfirmed) {
          // Telegram may already have delivered the button. Leave the offer claimable
          // without recording a confirmed prompt or sending a replacement.
          await this.close(session);
          return {
            status: "unconfirmed", action, host,
            message: "I couldn’t confirm delivery of the sign-in button. If you see it, you can still use it. If it doesn’t appear, wait five minutes and ask me for a fresh link. Don’t send another link now.",
          };
        }
        this.auth.setState(id, "offered", "cancelled");
        throw new Error("Tandoor could not send the sign-in button.");
      }
    } else {
      session.handoff = { id, expires, started: false };
      try {
        await this.ui.bot.api.sendMessage(Number(owner), `Open the browser for ${host}. Tap Done when you’re finished.`, {
          reply_markup: { inline_keyboard: [[{ text: "Open Browser", web_app: { url: `${this.origin}/browser/app?request=${id}` } }]] },
          link_preview_options: { is_disabled: true },
        });
      } catch {
        delete session.handoff;
        throw new Error("Tandoor could not send the browser request.");
      }
    }
    this.auth.recordPrompt(owner, task);
    if (action === "sign_in") await this.close(session);
    const next = action === "sign_in"
      ? "Sign-in saves access for future requests. This task won’t restart automatically."
      : "Tandoor will continue after the browser handoff.";
    return { status: "waiting", action, host, message: `The prompt already answered the user in Telegram. End this run without another message. ${next}` };
  }

  private async findConnection(account: BrowserAccount, timeout?: number) {
    for await (const connection of this.kernel.auth.connections.list(
      { profile_name: account.profile, domain: account.host }, timeout === undefined ? undefined : { timeout },
    )) {
      if (connection.profile_name === account.profile && connection.domain === account.host) return connection.id;
    }
    return undefined;
  }

  private async ensureConnection(account: BrowserAccount) {
    const existing = account.connection ?? await this.findConnection(account);
    if (existing) {
      const updated = await this.ignoreMissing(() => this.kernel.auth.connections.update(existing, {
        health_checks: false, auto_reauth: false,
      }));
      if (updated) {
        this.auth.setConnection(account.owner, account.host, existing);
        return existing;
      }
      this.auth.clearConnection(account, existing);
    }
    const credential = account.credential_retry ? account.credential : null;
    const saved = credential ? await this.ignoreMissing(() => this.kernel.credentials.retrieve(credential)) : undefined;
    this.auth.connectionIntent(account, true);
    try {
      const connection = await this.kernel.auth.connections.create({
        domain: account.host, profile_name: account.profile, allowed_domains: [account.host],
        ...(saved ? { credential: { name: saved.name } } : {}),
        health_checks: false, auto_reauth: false, save_credentials: true, hitl: true, record_session: false,
      });
      this.auth.setConnection(account.owner, account.host, connection.id);
      return connection.id;
    } catch (error) {
      // If the response is ambiguous, look up this exact profile/domain on the next sweep.
      if (error instanceof Kernel.APIError && error.status && error.status < 500 &&
          ![408, 409].includes(error.status)) this.auth.connectionIntent(account, false);
      throw error;
    }
  }

  private async releaseIdleConnection(account: BrowserAccount, observed?: ManagedAuthState) {
    if (account.disconnecting || this.auth.hasActiveConnectionUse(account)) return;
    const timeout = AUTH_BACKGROUND_TIMEOUT_MS;
    const id = account.connection ?? (account.connection_intent ? await this.findConnection(account, timeout) : undefined);
    if (!id) {
      if (account.connection_intent) this.auth.connectionIntent(account, false);
      return;
    }
    this.auth.setConnection(account.owner, account.host, id);
    const state = observed?.id === id ? observed
      : await this.ignoreMissing(() => this.kernel.auth.connections.retrieve(id, { timeout }));
    if (state) {
      if (state.domain !== account.host || state.profile_name !== account.profile) return;
      const credential = state.credential && "name" in state.credential ? state.credential.name : undefined;
      if (state.status === "AUTHENTICATED" && state.flow_status === "SUCCESS") {
        this.auth.saveVerifiedProfile(account, credential);
      } else if (credential) this.auth.setCredential(account.owner, account.host, credential);
      await this.ignoreMissing(() => this.kernel.auth.connections.delete(id, { timeout }));
    }
    this.auth.clearConnection(account, id);
  }

  private async ignoreMissing<T>(fn: () => Promise<T>): Promise<T | undefined> {
    try { return await fn(); }
    catch (error) {
      if (error instanceof Kernel.APIError && (error.status === 404 || error.status === 410)) return undefined;
      throw error;
    }
  }

  private async publishLogin(login: BrowserSignIn): Promise<void> {
    const retry = canRetrySignIn(login.state);
    if (retry && login.message_id === null) {
      // With no known message to edit, leave retry available on request only.
      this.auth.stopEditing(login.id, login.state);
      return;
    }
    const title = login.state === "expired_link" ? `Your sign-in link for ${login.host} expired.`
      : login.state === "expired_session" ? `Your sign-in session for ${login.host} timed out.`
      : `Sign-in to ${login.host} didn’t finish.`;
    const retryText = login.state === "capacity"
      ? `All website sign-in slots are in use. Wait a few minutes, then tap Try Again to sign in to ${login.host}.`
      : signInRetryText(title);
    const button = retry
      ? { text: "Try Again", callback_data: `br:retry:${login.id}` }
      : { text: "Sign In", web_app: { url: `${this.origin}/browser/app?request=${login.id}` } };
    try {
      const messageId = await publishSignInMessage(this.ui.bot.api, Number(login.owner), login.message_id ?? undefined,
        retry ? retryText : login.prompt ?? browserSignInCopy(login.host, undefined),
        { inline_keyboard: [[button]] });
      try { this.auth.promptEdited(login.id, login.state, messageId); }
      catch (error) { throw new SignInMessageNotConfirmed("The sign-in message was sent, but its status could not be saved.", { cause: error }); }
    } catch (error) {
      // An edit can be replayed. A fallback send might already have reached Telegram.
      if (error instanceof SignInMessageNotConfirmed) this.auth.stopEditing(login.id, login.state);
      throw error;
    }
  }

  private async pollLogin(login: BrowserSignIn) {
    if (!this.allowed(login.owner) || this.operations.has(login.owner)) return;
    await this.exclusive(login.owner, async () => {
      const fresh = this.auth.signIn(login.id);
      if (!fresh) return;
      if (canRetrySignIn(fresh.state)) {
        if (fresh.needs_edit) await this.publishLogin(fresh);
        return;
      }
      const account = this.auth.account(login.owner, login.host);
      if (fresh.state === "waiting") {
        if (account?.disconnecting) return;
        const connection = account?.connection;
        const observed = connection
          ? await this.ignoreMissing(() => this.kernel.auth.connections.retrieve(connection, { timeout: AUTH_BACKGROUND_TIMEOUT_MS })).catch((error: unknown) => {
            if (fresh.deadline > Date.now()) throw error;
            return undefined;
          })
          : undefined;
        const state = observed && account && observed.domain === login.host && observed.profile_name === account.profile &&
          observed.flow_type === fresh.flowType &&
          (!observed.flow_expires_at || Date.parse(observed.flow_expires_at) === Date.parse(fresh.flowDeadline ?? ""))
          ? observed : undefined;
        if (account && state?.status === "AUTHENTICATED" && state.flow_status === "SUCCESS") {
          const credential = state.credential && "name" in state.credential ? state.credential.name : undefined;
          this.auth.saveVerifiedProfile(account, credential);
          if (credential) this.auth.allowCredentialRetry(account, true);
          this.auth.setState(login.id, "waiting", "connected");
          await this.releaseIdleConnection(account, state).catch(() => undefined);
        } else {
          const status = state?.flow_status;
          const failed = status === "FAILED" || status === "CANCELED";
          if (!failed && status !== "EXPIRED" && fresh.deadline > Date.now()) return;
          if (account && fresh.flowType === "REAUTH") this.auth.allowCredentialRetry(account, false);
          this.auth.setState(login.id, "waiting", failed ? "failed" : "expired_session");
          if (account) await this.releaseIdleConnection(account, state).catch(() => undefined);
          await this.publishLogin(this.auth.signIn(login.id)!);
          return;
        }
      } else if (!account || account.disconnecting || fresh.state !== "connected" || fresh.delivered) return;
      await replaceSignInMessage(this.ui.bot.api, Number(fresh.owner), fresh.message_id ?? undefined,
        `Signed in to ${fresh.host}. Tell me what you’d like me to do next.`);
      this.auth.delivered(login.id);
    });
  }

  private async poll(enqueueHandoff: EnqueueHandoff): Promise<void> {
    const now = Date.now();
    await Promise.allSettled(this.auth.poll().map((login) => this.pollLogin(login)));
    await Promise.allSettled(this.auth.outbox().filter((entry) => !this.operations.has(entry.owner)).map(({ owner, id, text }) =>
      this.exclusive(owner, async () => {
        if (this.allowed(owner)) await enqueueHandoff(owner, id, text);
        this.auth.unstage(id);
      })));
    if (now < this.nextSweep) return;
    this.nextSweep = now + 15_000;
    this.auth.prunePrompts();
    await Promise.allSettled(this.auth.idleConnections().filter(({owner}) => !this.operations.has(owner)).map(({ owner, host }) =>
      this.exclusive(owner, async () => {
        const current = this.auth.account(owner, host);
        if (current) await this.releaseIdleConnection(current);
      })));
    for (const session of [...this.sessions.values()]) {
      if (this.operations.has(session.owner)) continue;
      if (session.expires <= now || (session.handoff && session.handoff.expires <= now)) {
        await this.exclusive(session.owner, () => this.close(session)).catch(() => undefined);
      }
    }
    await Promise.allSettled([...this.dropping.values()].filter(({session}) => !this.operations.has(session.owner))
      .map((closing) => this.exclusive(closing.session.owner, async () => {
        if (this.dropping.get(closing.session.id) !== closing) return;
        if (closing.until <= Date.now()) this.resolveClose(closing, false);
        else await this.confirmClose(closing);
      })));
  }
}
