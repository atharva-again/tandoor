import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { browserRecord } from "../../shared/src/browser-contract.js";
import { BrowserSignInCapacity, type BrowserService } from "./browser-service.js";

const APP = "/browser/app";
const PAGE = `<!doctype html><html lang="en" data-theme="system"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">
<title>Tandoor Browser</title><link rel="icon" type="image/png" href="${APP}/mascot.png">
<link rel="stylesheet" href="${APP}/client.css"><link rel="stylesheet" href="${APP}/layout.css"></head><body><div class="browser-shell">
<img class="browser-logo" src="${APP}/mascot.png" width="40" height="40" alt="Tandoor">
<main id="app"><p role="status">Opening…</p></main></div>
<script type="module" src="${APP}/client.js"></script></body></html>`;
const HARDEN = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": [
    "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https://*.onkernel.com https://*.kernel.sh",
    "font-src 'self'",
    "connect-src 'self' https://api.onkernel.com",
    "frame-src https://*.onkernel.com https://*.kernel.sh https://*.onkernel.com:8443 https://*.kernel.sh:8443",
    "frame-ancestors 'self' https://web.telegram.org", "base-uri 'none'", "form-action 'none'",
  ].join("; "),
};

/** Only Telegram-signed, recent launch data can authorize the account that owns a request. */
function telegramOwner(initData: string, botToken: string): string | undefined {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !/^[a-f0-9]{64}$/.test(hash)) return;
  const pairs = [...params.entries()];
  if (new Set(pairs.map(([key]) => key)).size !== pairs.length) return;
  const seconds = Number(params.get("auth_date"));
  const age = Math.floor(Date.now() / 1000) - seconds;
  if (!Number.isSafeInteger(seconds) || age < -30 || age > 20 * 60) return;
  const check = pairs.filter(([key]) => key !== "hash").sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)
    .map(([key, value]) => `${key}=${value}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(check).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, "hex"))) return;
  try {
    const user = browserRecord(JSON.parse(params.get("user") ?? ""));
    if (typeof user.id === "number" && Number.isSafeInteger(user.id) && user.id > 0) return String(user.id);
  } catch { /* Malformed launch data. */ }
}

async function requestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 12_000) throw new Error("Browser request is too large.");
    chunks.push(bytes);
  }
  return browserRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

export class BrowserApp {
  private readonly assets = new Map<string, { contentType: string; bytes: Uint8Array }>();
  constructor(private readonly service: BrowserService, private readonly token: string) {}

  async prepare() {
    const extension = extname(fileURLToPath(import.meta.url));
    const layout = [
      new URL("./browser-app.css", import.meta.url),
      new URL("../../../../packages/gateway/src/browser-app.css", import.meta.url),
    ].map((asset) => fileURLToPath(asset)).find(existsSync);
    if (!layout) throw new Error("Could not locate the Tandoor browser stylesheet.");
    const outdir = resolve("tandoor-browser-client");
    const bundled = await build({
      entryPoints: { client: fileURLToPath(new URL(`./browser-app-client${extension}`, import.meta.url)), layout },
      bundle: true, write: false, outdir, format: "esm",
      platform: "browser", target: ["es2022"], minify: true,
      publicPath: APP, assetNames: "fonts/[name]-[hash]", loader: { ".woff2": "file", ".woff": "file" },
      define: { "process.env.NODE_ENV": '"production"' },
    });
    const contentTypes = new Map([
      [".js", "text/javascript; charset=utf-8"], [".css", "text/css; charset=utf-8"],
      [".woff2", "font/woff2"], [".woff", "font/woff"],
    ]);
    for (const output of bundled.outputFiles) {
      const contentType = contentTypes.get(extname(output.path));
      if (contentType) this.assets.set(`${APP}/${relative(outdir, output.path)}`, { contentType, bytes: output.contents });
    }
    const mascot = await readFile(createRequire(import.meta.url).resolve("@tandoor/brand/assets/apple-touch-icon.png"));
    this.assets.set(`${APP}/mascot.png`, { contentType: "image/png", bytes: mascot });
    if (["client.js", "client.css", "layout.css"].some((file) => !this.assets.has(`${APP}/${file}`))) {
      throw new Error("Could not bundle the Kernel sign-in page.");
    }
  }

  async handle(request: IncomingMessage, response: ServerResponse, path: string): Promise<boolean> {
    if (path !== APP && !path.startsWith(`${APP}/`)) return false;
    const send = (status: number, contentType: string, body: string | Uint8Array) => {
      response.writeHead(status, { ...HARDEN, "Content-Type": contentType }).end(body);
    };
    const json = (status: number, value: unknown) => send(status, "application/json; charset=utf-8", JSON.stringify(value));
    if (request.headers.host?.toLowerCase() !== new URL(this.service.origin).host.toLowerCase()) {
      json(404, { error: "Not found." });
    } else if (request.method === "GET") {
      const asset = this.assets.get(path);
      if (path === APP) send(200, "text/html; charset=utf-8", PAGE);
      else if (asset) send(200, asset.contentType, asset.bytes);
      else json(404, { error: "Not found." });
    } else if (request.method === "POST" && [`${APP}/start`, `${APP}/status`, `${APP}/finish`].includes(path)) {
      if (request.headers.origin !== this.service.origin || request.headers["content-type"] !== "application/json") {
        json(403, { error: "Open this request in Telegram." });
        return true;
      }
      try {
        const body = await requestBody(request);
        const owner = typeof body.initData === "string" ? telegramOwner(body.initData, this.token) : undefined;
        if (!owner || typeof body.request !== "string" || !/^[a-f0-9]{32}$/.test(body.request)) {
          json(403, { error: "Open this request from Tandoor’s private Telegram chat." });
        } else if (path === `${APP}/start`) {
          const state = this.service.appStatus(owner, body.request);
          if (state === "expired_link" || state === "expired_session") {
            json(410, { error: "This sign-in expired. Return to Telegram and tap Try Again if available, or ask for a fresh link." });
          } else {
            // Measure gateway startup separately from the provider's form discovery.
            const started = performance.now();
            const app = await this.service.startApp(owner, body.request);
            response.setHeader("Server-Timing", `browser-start;dur=${Math.round(performance.now() - started)}`);
            json(200, app);
          }
        } else if (path === `${APP}/status`) {
          json(200, { state: this.service.appStatus(owner, body.request) });
        } else {
          json(200, await this.service.completeHandoff(owner, body.request));
        }
      } catch (error) {
        if (error instanceof BrowserSignInCapacity) json(409, { error: error.message, code: "sign_in_capacity" });
        else json(409, { error: "This request couldn’t be completed. Return to Tandoor in Telegram to try again." });
      }
    } else json(404, { error: "Not found." });
    return true;
  }
}
