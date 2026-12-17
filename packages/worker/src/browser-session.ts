import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import type { BrowserLease } from "../../shared/src/browser-contract.js";

const CONNECTION_IDLE_MS = 5 * 60_000;
export const BROWSER_ACTION_MS = 12_000;

type Connection = { browser: Browser; context: BrowserContext; idle?: NodeJS.Timeout };

/** Native refs belong to the Playwright connection that produced the snapshot. */
export class WorkerBrowserSessions {
  private readonly connections = new Map<string, Connection>();

  async get(lease: BrowserLease): Promise<Connection> {
    let current = this.connections.get(lease.browser);
    if (!current) {
      const browser = await chromium.connectOverCDP(lease.endpoint, { timeout: BROWSER_ACTION_MS, noDefaults: true })
        .catch(() => { throw new Error("Could not connect to this browser. Open a new browser if the session expired."); });
      const context = browser.contexts()[0];
      if (!context) {
        await browser.close().catch(() => undefined);
        throw new Error("The browser session has no usable context.");
      }
      current = { browser, context };
      const connection = current;
      this.connections.set(lease.browser, connection);
      browser.once("disconnected", () => {
        clearTimeout(connection.idle);
        if (this.connections.get(lease.browser) === connection) this.connections.delete(lease.browser);
      });
    }
    clearTimeout(current.idle);
    const { browser } = current;
    current.idle = setTimeout(() => { void browser.close().catch(() => undefined); }, CONNECTION_IDLE_MS);
    current.idle.unref();
    return current;
  }
}

export function browserTarget(page: Page, target: string, frame?: string) {
  const root = frame ? page.frameLocator(frame) : page;
  return root.locator(/^e\d+$/.test(target) ? `aria-ref=${target}` : target);
}

export function browserPage(context: BrowserContext, tab: number): Page {
  const page = context.pages()[tab];
  if (!page) throw new Error("Unknown browser tab. Inspect an open tab or open a new one.");
  return page;
}

export function browserUrl(value: string): URL {
  const url = URL.parse(value);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new Error("Choose an HTTP or HTTPS URL without embedded credentials.");
  }
  return url;
}

function displayUrl(value: string): string {
  const url = URL.parse(value);
  return url && (url.protocol === "https:" || url.protocol === "http:")
    ? `${url.origin}${url.pathname}` : value === "about:blank" ? value : "";
}

export async function browserSnapshot(lease: BrowserLease, page: Page, signal: AbortSignal) {
  const pages = page.context().pages();
  const metadata = {
    browser: lease.browser, tab: pages.indexOf(page), url: displayUrl(page.url()),
    savedProfileAttached: lease.savedProfileAttached,
    tabs: pages.map((entry, tab) => ({ tab, url: displayUrl(entry.url()) })),
  };
  try {
    const snapshot = await page.ariaSnapshot({ mode: "ai", timeout: 4_000, signal });
    // Keep Playwright's native snapshot and refs; don't surface URL query strings from signed links.
    const text = snapshot.replace(/^(\s*-\s+\/url:\s+[^?\r\n#]*)(?:[?#][^\r\n]*)$/gm, "$1");
    return { ...metadata, snapshot: text.slice(0, 24_000), ...(text.length > 24_000 ? { truncated: true } : {}) };
  } catch {
    signal.throwIfAborted();
    return { ...metadata, snapshot: null, note: "Page view unavailable. Inspect the current or newly opened tab." };
  }
}
