import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BrowserSignInState } from "../../shared/src/browser-contract.js";

export type BrowserAccount = {
  owner: string; host: string; profile: string; connection: string | null; disconnecting: number;
  credential: string | null; profile_ready: number; connection_intent: number; credential_retry: number;
};
export type BrowserSignIn = {
  id: string; owner: string; host: string; deadline: number; flowDeadline: string | null; flowType: "LOGIN" | "REAUTH";
  state: BrowserSignInState;
  delivered: number; message_id: number | null; prompt: string | null; needs_edit: number;
};

const retryStates = ["expired_link", "expired_session", "failed", "capacity"] as const;
type RetryableState = typeof retryStates[number];
type RetryableSignIn = BrowserSignIn & { state: RetryableState };

export function canRetrySignIn(state: BrowserSignInState): state is RetryableState {
  return retryStates.some((eligible) => eligible === state);
}

export class BrowserAuthStore {
  private constructor(private readonly db: DatabaseSync) {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS browser_accounts (
        owner TEXT NOT NULL, host TEXT NOT NULL, profile TEXT NOT NULL UNIQUE,
        connection TEXT, disconnecting INTEGER NOT NULL DEFAULT 0, credential TEXT,
        connection_intent INTEGER NOT NULL DEFAULT 0, profile_ready INTEGER NOT NULL DEFAULT 0,
        credential_retry INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (owner, host)
      );
      CREATE TABLE IF NOT EXISTS browser_signins (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, host TEXT NOT NULL,
        deadline INTEGER NOT NULL, flowDeadline TEXT, flowType TEXT NOT NULL DEFAULT 'LOGIN',
        state TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0,
        message_id INTEGER, prompt TEXT, needs_edit INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS browser_signins_pending ON browser_signins(state, delivered);
      CREATE TABLE IF NOT EXISTS browser_previous_credentials (
        profile TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (profile, name)
      );
      CREATE TABLE IF NOT EXISTS browser_outbox (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, text TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS browser_prompts (
        owner TEXT NOT NULL, task TEXT NOT NULL, sent_at INTEGER NOT NULL,
        PRIMARY KEY (owner, task)
      );
      -- Interrupted browser writes are uncertain. Resume with the warning, never with a retry.
      UPDATE browser_outbox SET ready = 1 WHERE ready = 0;
    `);
  }

  static async open(dataDir: string) {
    const directory = join(dataDir, "gateway");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return new BrowserAuthStore(new DatabaseSync(join(directory, "browser.sqlite")));
  }

  account(owner: string, host: string): BrowserAccount | undefined {
    return this.db.prepare("SELECT * FROM browser_accounts WHERE owner = ? AND host = ?").get(owner, host) as BrowserAccount | undefined;
  }
  accounts(owner: string): BrowserAccount[] {
    return this.db.prepare("SELECT * FROM browser_accounts WHERE owner = ? ORDER BY host").all(owner) as BrowserAccount[];
  }
  ensureAccount(owner: string, host: string): BrowserAccount {
    this.db.prepare("INSERT OR IGNORE INTO browser_accounts (owner, host, profile) VALUES (?, ?, ?)")
      .run(owner, host, `tandoor-${randomBytes(16).toString("hex")}`);
    return this.account(owner, host)!;
  }
  setConnection(owner: string, host: string, connection: string) {
    this.db.prepare("UPDATE browser_accounts SET connection = ?, connection_intent = 0 WHERE owner = ? AND host = ?")
      .run(connection, owner, host);
  }
  connectionIntent(account: BrowserAccount, pending: boolean) {
    this.db.prepare("UPDATE browser_accounts SET connection_intent = ? WHERE owner = ? AND host = ? AND profile = ?")
      .run(Number(pending), account.owner, account.host, account.profile);
  }
  clearConnection(account: BrowserAccount, connection: string) {
    this.db.prepare("UPDATE browser_accounts SET connection = NULL, connection_intent = 0 WHERE owner = ? AND host = ? AND connection = ?")
      .run(account.owner, account.host, connection);
  }
  saveVerifiedProfile(account: BrowserAccount, credential?: string) {
    if (credential) this.setCredential(account.owner, account.host, credential);
    this.db.prepare(`UPDATE browser_accounts SET profile_ready = 1
      WHERE owner = ? AND host = ? AND profile = ? AND disconnecting = 0`)
      .run(account.owner, account.host, account.profile);
  }
  hasActiveConnectionUse(account: BrowserAccount): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM browser_signins WHERE owner = ? AND host = ?
      AND state IN ('starting','waiting') LIMIT 1`).get(account.owner, account.host));
  }
  idleConnections(): BrowserAccount[] {
    return this.db.prepare(`SELECT a.* FROM browser_accounts a
      WHERE (a.connection IS NOT NULL OR a.connection_intent = 1) AND a.disconnecting = 0
      AND NOT EXISTS (SELECT 1 FROM browser_signins s WHERE s.owner = a.owner AND s.host = a.host
        AND s.state IN ('starting','waiting'))`).all() as BrowserAccount[];
  }
  setCredential(owner: string, host: string, credential: string) {
    this.db.prepare(`INSERT OR IGNORE INTO browser_previous_credentials (profile, name)
      SELECT profile, credential FROM browser_accounts WHERE owner = ? AND host = ? AND credential IS NOT NULL AND credential <> ?`)
      .run(owner, host, credential);
    this.db.prepare(`UPDATE browser_accounts SET credential_retry = CASE WHEN credential IS ? THEN credential_retry ELSE 1 END,
      credential = ? WHERE owner = ? AND host = ?`).run(credential, credential, owner, host);
  }
  allowCredentialRetry(account: BrowserAccount, allow: boolean) {
    this.db.prepare("UPDATE browser_accounts SET credential_retry = ? WHERE owner = ? AND host = ? AND profile = ?")
      .run(Number(allow), account.owner, account.host, account.profile);
  }
  previousCredentials(profile: string): string[] {
    return (this.db.prepare("SELECT name FROM browser_previous_credentials WHERE profile = ?").all(profile) as { name: string }[])
      .map(({name}) => name);
  }
  forgetPreviousCredentials(profile: string) {
    this.db.prepare("DELETE FROM browser_previous_credentials WHERE profile = ?").run(profile);
  }
  beginDisconnect(owner: string, host: string) {
    this.db.prepare("UPDATE browser_accounts SET disconnecting = 1 WHERE owner = ? AND host = ?").run(owner, host);
  }
  deleteAccount(owner: string, host: string) {
    this.db.prepare("DELETE FROM browser_accounts WHERE owner = ? AND host = ?").run(owner, host);
  }
  signIn(id: string): BrowserSignIn | undefined {
    return this.db.prepare("SELECT * FROM browser_signins WHERE id = ?").get(id) as BrowserSignIn | undefined;
  }
  pending(owner: string): BrowserSignIn | undefined {
    // A waiting flow owns its connection until the poller checks for success and resolves it.
    return this.db.prepare(`SELECT * FROM browser_signins WHERE owner = ? AND
      (state = 'waiting' OR (deadline > ? AND state IN ('offered','starting'))) LIMIT 1`)
      .get(owner, Date.now()) as BrowserSignIn | undefined;
  }
  retryCandidates(owner: string): RetryableSignIn[] {
    return this.db.prepare(`SELECT * FROM browser_signins AS attempt
      WHERE owner = ? AND deadline > ? AND state IN (${retryStates.map(() => "?").join(", ")})
      AND NOT EXISTS (SELECT 1 FROM browser_signins AS newer
        WHERE newer.owner = attempt.owner AND newer.host = attempt.host AND newer.rowid > attempt.rowid)
      ORDER BY rowid DESC LIMIT 12`).all(owner, Date.now() - 86_400_000, ...retryStates) as RetryableSignIn[];
  }
  offer(id: string, owner: string, host: string, deadline: number, prompt: string | null): BrowserSignIn {
    return this.db.prepare(`INSERT INTO browser_signins (id,owner,host,deadline,prompt,state)
      VALUES (?,?,?,?,?,'offered') RETURNING *`).get(id, owner, host, deadline, prompt) as BrowserSignIn;
  }
  promptEdited(id: string, state: BrowserSignIn["state"], messageId: number) {
    this.db.prepare("UPDATE browser_signins SET message_id = ?, needs_edit = 0 WHERE id = ? AND state = ?")
      .run(messageId, id, state);
  }
  stopEditing(id: string, state: BrowserSignIn["state"]) {
    this.db.prepare("UPDATE browser_signins SET needs_edit = 0 WHERE id = ? AND state = ?").run(id, state);
  }
  retry(previous: RetryableSignIn, id: string, deadline: number): BrowserSignIn | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const changed = this.db.prepare(`UPDATE browser_signins SET state = 'replaced', needs_edit = 0
        WHERE id = ? AND state = ? AND rowid = (SELECT MAX(rowid) FROM browser_signins WHERE owner = ? AND host = ?)`)
        .run(previous.id, previous.state, previous.owner, previous.host).changes;
      const next = changed ? this.offer(id, previous.owner, previous.host, deadline, previous.prompt) : undefined;
      this.db.exec("COMMIT");
      return next;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  restoreRetry(previous: RetryableSignIn, replacementId: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const removed = this.db.prepare("DELETE FROM browser_signins WHERE id = ? AND state = 'offered' AND message_id IS NULL")
        .run(replacementId).changes;
      if (removed) this.db.prepare("UPDATE browser_signins SET state = ?, needs_edit = ? WHERE id = ? AND state = 'replaced'")
        .run(previous.state, previous.needs_edit, previous.id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  claim(id: string): boolean {
    const now = Date.now();
    return this.db.prepare("UPDATE browser_signins SET state = 'starting', deadline = ? WHERE id = ? AND state = 'offered' AND deadline > ?")
      .run(now + 120_000, id, now).changes === 1;
  }
  wait(id: string, flowDeadline: string, expires: number, flowType: BrowserSignIn["flowType"]): boolean {
    return this.db.prepare("UPDATE browser_signins SET state = 'waiting', flowDeadline = ?, deadline = ?, flowType = ? WHERE id = ? AND state = 'starting'")
      .run(flowDeadline, expires, flowType, id).changes === 1;
  }
  setState(id: string, from: BrowserSignIn["state"], to: BrowserSignIn["state"]): boolean {
    const retry = Number(canRetrySignIn(to));
    return this.db.prepare(`UPDATE browser_signins SET state = ?, needs_edit = ?,
      deadline = CASE WHEN ? THEN MIN(deadline, ?) ELSE deadline END WHERE id = ? AND state = ?`)
      .run(to, retry, retry, Date.now(), id, from).changes === 1;
  }
  cancel(owner: string, host: string): boolean {
    return this.db.prepare(`UPDATE browser_signins SET state = 'cancelled', needs_edit = 0
      WHERE owner = ? AND host = ? AND state NOT IN ('cancelled','replaced')`).run(owner, host).changes > 0;
  }
  expireUnopened(now: number, owner?: string) {
    this.db.prepare(`UPDATE browser_signins
      SET state = CASE WHEN state = 'offered' THEN 'expired_link' ELSE 'expired_session' END, needs_edit = 1
      WHERE deadline <= ? AND state IN ('offered','starting') AND (? IS NULL OR owner = ?)`)
      .run(now, owner ?? null, owner ?? null);
  }
  poll(): BrowserSignIn[] {
    const now = Date.now();
    this.expireUnopened(now);
    this.db.prepare("DELETE FROM browser_signins WHERE deadline < ? AND (state <> 'connected' OR delivered = 1)").run(now - 86_400_000);
    return this.db.prepare(`SELECT * FROM browser_signins WHERE needs_edit = 1 OR state = 'waiting'
      OR (state = 'connected' AND delivered = 0)`).all() as BrowserSignIn[];
  }
  delivered(id: string): void {
    this.db.prepare("UPDATE browser_signins SET delivered = 1 WHERE id = ? AND state = 'connected'").run(id);
  }
  stage(id: string, owner: string, text: string) {
    this.db.prepare("INSERT INTO browser_outbox (id,owner,text,created) VALUES (?,?,?,?)").run(id, owner, text, Date.now());
  }
  ready(id: string, text?: string) {
    this.db.prepare("UPDATE browser_outbox SET text = COALESCE(?, text), ready = 1 WHERE id = ?").run(text ?? null, id);
  }
  outbox(): {id: string; owner: string; text: string}[] {
    this.db.prepare("DELETE FROM browser_outbox WHERE created < ?").run(Date.now() - 86_400_000);
    return this.db.prepare("SELECT id, owner, text FROM browser_outbox WHERE ready = 1 ORDER BY created LIMIT 20").all() as
      {id: string; owner: string; text: string}[];
  }
  recordPrompt(owner: string, task: string) {
    this.db.prepare("INSERT OR IGNORE INTO browser_prompts (owner,task,sent_at) VALUES (?,?,?)").run(owner, task, Date.now());
  }
  hasPrompt(owner: string, task: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM browser_prompts WHERE owner = ? AND task = ?").get(owner, task));
  }
  prunePrompts() {
    this.db.prepare("DELETE FROM browser_prompts WHERE sent_at < ?").run(Date.now() - 7 * 86_400_000);
  }
  unstage(id: string) { this.db.prepare("DELETE FROM browser_outbox WHERE id = ?").run(id); }
  cancelOutbox(owner: string) { this.db.prepare("DELETE FROM browser_outbox WHERE owner = ?").run(owner); }
  close(): void { this.db.close(); }
}
