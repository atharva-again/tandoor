export const BROWSER_SERVICE = "tandoor_browser";
export const BROWSER_OPERATIONS = ["open", "access", "save_download", "request_user"] as const;
export const BROWSER_USER_ACTIONS = ["sign_in", "take_over"] as const;
export const BROWSER_FILE_LIMIT = 10 * 1024 * 1024;
export const BROWSER_SIGN_IN_PURPOSE_LIMIT = 100;

export function browserEventTask(owner: string, eventId: string): string {
  return `telegram:${owner}:browser:${eventId}`;
}

export type BrowserAppStart =
  | { kind: "login"; host: string; sessionId: string; code: string }
  | { kind: "login_wait"; host: string }
  | { kind: "connected" }
  | { kind: "handoff"; host: string; url: string };

export type BrowserSignInState =
  | "offered" | "starting" | "waiting" | "connected"
  | "expired_link" | "expired_session" | "failed" | "capacity" | "cancelled" | "replaced";
export type BrowserAppStatus = { state: BrowserSignInState | "unavailable" };

export type BrowserHandoffFinish = { state: "closed" | "closing" };

export type BrowserLease = { browser: string; endpoint: string; savedProfileAttached: boolean };

// Chromium's allowAndName mode stores downloads under the CDP download GUID.
export const BROWSER_DOWNLOAD_DIR = "/tmp/tandoor-browser-downloads";
export const BROWSER_DOWNLOAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function browserRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid browser request.");
  return value as Record<string, unknown>;
}

export function parseBrowserLease(value: unknown): BrowserLease {
  const { browser, endpoint, savedProfileAttached } = browserRecord(value);
  if (typeof browser !== "string" || typeof endpoint !== "string" ||
      URL.parse(endpoint)?.protocol !== "wss:" || typeof savedProfileAttached !== "boolean") {
    throw new Error("The browser service returned an invalid connection.");
  }
  return { browser, endpoint, savedProfileAttached };
}
