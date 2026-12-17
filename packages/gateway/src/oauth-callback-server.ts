import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { TandoorConfig } from "../../shared/src/config.js";
import {
  GOOGLE_OAUTH_CALLBACK_PATH,
  GOOGLE_OAUTH_COMPLETE_PATH,
  MCP_OAUTH_CALLBACK_PATH,
  MCP_OAUTH_COMPLETE_PATH,
  MCP_OAUTH_OPEN_PATH,
} from "../../shared/src/config.js";
import { MCP_SIGN_IN_NAMES, type McpSignInService } from "../../shared/src/mcp-config.js";
import type { BrowserApp } from "./browser-app.js";

const GOOGLE_OAUTH_OPEN_PATH = "/oauth/google/open";
const GOOGLE_OAUTH_LOGO_PATH = "/assets/tandoor-logo.png";
const GOOGLE_OAUTH_SAD_LOGO_PATH = "/assets/tandoor-logo-sad-v2.png";
const MCP_PARTNER_LOGOS = {
  metakip: "metakip-logo.svg",
  github: "github-logo.svg",
  cloudflare: "cloudflare-logo.svg",
} satisfies Record<McpSignInService, string>;

function isMcpSignInService(service: string | null): service is McpSignInService {
  return service !== null && Object.hasOwn(MCP_PARTNER_LOGOS, service);
}

type OAuthAssetRoute = {
  kind: "asset";
  asset: URL;
  contentType: string;
  cacheControl?: string;
};

type OAuthRequestRoute = OAuthAssetRoute | {
  kind: "google" | "mcp";
  action: "open" | "callback" | "complete";
};

function brandAsset(filename: string): URL {
  const source = new URL(`../../brand/assets/${filename}`, import.meta.url);
  const compiled = new URL(`../../../../packages/brand/assets/${filename}`, import.meta.url);
  return [source, compiled].find((asset) => existsSync(fileURLToPath(asset))) ?? source;
}

const OAUTH_ROUTES = new Map<string, OAuthRequestRoute>([
  [GOOGLE_OAUTH_OPEN_PATH, { kind: "google", action: "open" }],
  [GOOGLE_OAUTH_CALLBACK_PATH, { kind: "google", action: "callback" }],
  [GOOGLE_OAUTH_COMPLETE_PATH, { kind: "google", action: "complete" }],
  [MCP_OAUTH_OPEN_PATH, { kind: "mcp", action: "open" }],
  [MCP_OAUTH_CALLBACK_PATH, { kind: "mcp", action: "callback" }],
  [MCP_OAUTH_COMPLETE_PATH, { kind: "mcp", action: "complete" }],
  [GOOGLE_OAUTH_LOGO_PATH, { kind: "asset", asset: brandAsset("tandoor-logo.png"), contentType: "image/png" }],
  [GOOGLE_OAUTH_SAD_LOGO_PATH, { kind: "asset", asset: brandAsset("tandoor-logo-sad.png"), contentType: "image/png", cacheControl: "no-store" }],
]);
for (const filename of Object.values(MCP_PARTNER_LOGOS)) {
  OAUTH_ROUTES.set(`/assets/${filename}`, { kind: "asset", asset: brandAsset(filename), contentType: "image/svg+xml" });
}

export type GoogleLoginSessionState = {
  sessionId: string;
  email: string;
  authUrl: string;
  retryAuthUrl?: string;
  oauthState: string;
  expiresAt: number;
} & (
  | { status: "awaiting_callback" }
  | { status: "completing" }
);

export interface GoogleOAuthSession {
  state:
    | { status: "awaiting_email" }
    | { status: "starting" }
    | GoogleLoginSessionState;
}

export type GoogleLoginCompletionResult = "success" | "processing" | "failed";
export type GoogleLoginExpiryResult = "success" | "processing" | "failed";

export interface OAuthCallbackOptions<T extends GoogleOAuthSession> {
  browserApp?: BrowserApp;
  config: Pick<TandoorConfig,
    | "googleOAuthWebClientFile"
    | "googleOAuthRedirectUri"
    | "googleOAuthCallbackPort"
    | "mcpOAuthEnabled"
    | "mcpOAuthRedirectUri"
  >;
  google: {
    getLoginByState(state: string): T | undefined;
    completeLogin(login: T, authUrl: string): Promise<GoogleLoginCompletionResult>;
    expireLogin(login: T): Promise<GoogleLoginExpiryResult>;
  };
  mcp: {
    completeLogin(url: URL): Promise<"success" | "failed">;
    getAuthorizationUrl(state: string): string | undefined;
    getServerName(state: string): McpSignInService | undefined;
  };
}

export class OAuthCallbackServer<T extends GoogleOAuthSession> {
  private server: Server | undefined;

  constructor(private readonly options: OAuthCallbackOptions<T>) {}

  async start(): Promise<void> {
    if (!this.options.config.googleOAuthWebClientFile && !this.options.config.mcpOAuthEnabled && !this.options.browserApp) return;
    await this.options.browserApp?.prepare();
    const server = createServer((request, response) => {
      void this.handleRequest(request, response).catch(() => {
        this.respondFailure(response, request.url ?? "/");
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.options.config.googleOAuthCallbackPort, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const requestTarget = request.url ?? "/";
    if (requestTarget.length > 16_384) {
      this.respondFailure(response, requestTarget);
      return;
    }
    let url: URL;
    let route: OAuthRequestRoute | undefined;
    try {
      const path = new URL(requestTarget, "http://callback.invalid").pathname;
      if (await this.options.browserApp?.handle(request, response, path)) return;
      route = OAUTH_ROUTES.get(path);
    } catch {
      this.respondFailure(response, requestTarget);
      return;
    }
    if (!route) {
      response.writeHead(404, { "Cache-Control": "no-store" }).end("Not found.");
      return;
    }
    const googleRedirect = new URL(this.options.config.googleOAuthRedirectUri);
    const mcpRedirect = new URL(this.options.config.mcpOAuthRedirectUri);
    const host = request.headers.host?.toLowerCase();
    const expectedRedirect = route.kind === "google"
      ? googleRedirect
      : route.kind === "mcp"
        ? mcpRedirect
        : host === mcpRedirect.host.toLowerCase()
          ? mcpRedirect
          : googleRedirect;
    const allowedAssetHost = route.kind !== "asset" ||
      host === googleRedirect.host.toLowerCase() ||
      host === mcpRedirect.host.toLowerCase();
    try {
      url = new URL(requestTarget, expectedRedirect);
    } catch {
      this.respondFailure(response, requestTarget);
      return;
    }
    if (
      request.method !== "GET" ||
      !allowedAssetHost ||
      url.origin !== expectedRedirect.origin ||
      host !== expectedRedirect.host.toLowerCase()
    ) {
      this.respondFailure(response, requestTarget);
      return;
    }
    if (route.kind === "asset") {
      await this.sendLogo(response, route);
      return;
    }
    if (route.kind === "mcp" && route.action === "complete") {
      this.sendMcpCompletePage(
        response,
        url.searchParams.get("result"),
        url.searchParams.get("service"),
      );
      return;
    }
    if (route.kind === "mcp" && route.action === "open") {
      const states = url.searchParams.getAll("state");
      const authorizationUrl = states.length === 1 && states[0]
        ? this.options.mcp.getAuthorizationUrl(states[0])
        : undefined;
      if (!authorizationUrl) {
        this.redirectMcpResult(response, "failed");
        return;
      }
      response.writeHead(303, {
        Location: authorizationUrl,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      }).end();
      return;
    }
    if (route.kind === "mcp") {
      const states = url.searchParams.getAll("state");
      const codes = url.searchParams.getAll("code");
      const errors = url.searchParams.getAll("error");
      if (
        states.length !== 1 || !states[0] || states[0].length > 1_024 ||
        (codes.length + errors.length !== 1) ||
        (codes.length === 1 && !codes[0]) ||
        (errors.length === 1 && !errors[0])
      ) {
        this.redirectMcpResult(response, "failed");
        return;
      }
      const serverName = this.options.mcp.getServerName(states[0]);
      const result = await this.options.mcp.completeLogin(url);
      this.redirectMcpResult(response, result, serverName);
      return;
    }
    if (route.action === "complete") {
      this.sendCompletePage(response, url.searchParams.get("result"));
      return;
    }
    if (route.action === "open") {
      const states = url.searchParams.getAll("state");
      if (states.length !== 1 || !states[0] || states[0].length > 1_024) {
        this.redirectResult(response, "failed");
        return;
      }
      const login = this.options.google.getLoginByState(states[0]);
      if (!login || !("sessionId" in login.state) || login.state.oauthState !== states[0]) {
        this.redirectResult(response, "failed");
        return;
      }
      if (login.state.status === "completing") {
        this.redirectResult(response, "processing");
        return;
      }
      if (Date.now() > login.state.expiresAt) {
        const result = await this.options.google.expireLogin(login);
        this.redirectResult(response, result);
        return;
      }
      if (login.state.status !== "awaiting_callback") {
        this.redirectResult(response, "failed");
        return;
      }
      if (login.state.retryAuthUrl) {
        const result = await this.options.google.completeLogin(login, login.state.retryAuthUrl);
        this.redirectResult(response, result);
        return;
      }
      response.writeHead(303, {
        Location: login.state.authUrl,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      }).end();
      return;
    }
    const states = url.searchParams.getAll("state");
    const codes = url.searchParams.getAll("code");
    const errors = url.searchParams.getAll("error");
    if (
      states.length !== 1 ||
      !states[0] ||
      states[0].length > 1_024 ||
      codes.length + errors.length !== 1 ||
      (codes.length === 1 && !codes[0]) ||
      (errors.length === 1 && !errors[0])
    ) {
      this.redirectResult(response, "failed");
      return;
    }

    const state = states[0];
    const login = this.options.google.getLoginByState(state);
    if (!login || !("sessionId" in login.state) || login.state.oauthState !== state) {
      this.redirectResult(response, "failed");
      return;
    }
    if (login.state.status === "completing") {
      this.redirectResult(response, "processing");
      return;
    }
    if (Date.now() > login.state.expiresAt) {
      const result = await this.options.google.expireLogin(login);
      this.redirectResult(response, result);
      return;
    }
    if (login.state.status !== "awaiting_callback") {
      this.redirectResult(response, "failed");
      return;
    }

    const callbackUrl = new URL(this.options.config.googleOAuthRedirectUri);
    callbackUrl.search = url.search;
    const result = await this.options.google.completeLogin(login, callbackUrl.toString());
    this.redirectResult(response, result);
  }

  private redirectResult(response: ServerResponse, result: "success" | "processing" | "failed"): void {
    const location = new URL(GOOGLE_OAUTH_COMPLETE_PATH, this.options.config.googleOAuthRedirectUri);
    location.searchParams.set("result", result);
    response.writeHead(303, {
      Location: `${location.pathname}${location.search}`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    }).end();
  }

  private redirectMcpResult(
    response: ServerResponse,
    result: "success" | "failed",
    serverName?: McpSignInService,
  ): void {
    const location = new URL(MCP_OAUTH_COMPLETE_PATH, this.options.config.mcpOAuthRedirectUri);
    location.searchParams.set("result", result);
    if (serverName) location.searchParams.set("service", serverName);
    response.writeHead(303, {
      Location: `${location.pathname}${location.search}`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    }).end();
  }

  private respondFailure(response: ServerResponse, requestTarget: string): void {
    if (response.headersSent) return;
    let route: OAuthRequestRoute | undefined;
    try {
      route = OAUTH_ROUTES.get(new URL(requestTarget, "http://callback.invalid").pathname);
    } catch {
      route = undefined;
    }
    if (route?.kind === "mcp") this.redirectMcpResult(response, "failed");
    else if (route?.kind === "google") this.redirectResult(response, "failed");
    else response.writeHead(404, { "Cache-Control": "no-store" }).end("Not found.");
  }

  private sendMcpCompletePage(
    response: ServerResponse,
    result: string | null,
    service: string | null,
  ): void {
    const success = result === "success";
    const logo = success ? GOOGLE_OAUTH_LOGO_PATH : GOOGLE_OAUTH_SAD_LOGO_PATH;
    if (isMcpSignInService(service)) {
      const name = MCP_SIGN_IN_NAMES[service];
      this.sendOAuthCompletePage(response, {
        title: null,
        logo,
        partner: { name, logo: `/assets/${MCP_PARTNER_LOGOS[service]}`, failed: !success },
        message: success
          ? `${name} connected successfully to Tandoor.`
          : `Tandoor couldn’t connect ${name}.`,
        next: success
          ? "You can safely return to Telegram."
          : `Return to Telegram and try /login_${service} again.`,
      });
      return;
    }

    const safeServiceName = service && /^[A-Za-z0-9_-]{1,64}$/.test(service) ? service : undefined;
    const serviceName = safeServiceName
      ? `${safeServiceName.charAt(0).toUpperCase()}${safeServiceName.slice(1)}`
      : "MCP service";
    this.sendOAuthCompletePage(response, {
      title: null,
      logo,
      message: success
        ? `${serviceName} connected successfully to Tandoor.`
        : `Tandoor wasn’t able to finish connecting ${serviceName}.`,
      next: success
        ? "You can safely return to Telegram."
        : "Return to Telegram and start the sign-in again.",
    });
  }

  private async sendLogo(
    response: ServerResponse,
    { asset, contentType, cacheControl = "public, max-age=3600" }: OAuthAssetRoute,
  ): Promise<void> {
    const image = await readFile(asset);
    response.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": image.byteLength,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    }).end(image);
  }

  private sendCompletePage(response: ServerResponse, result: string | null): void {
    const state =
      result === "success"
        ? {
            title: null,
            logo: GOOGLE_OAUTH_LOGO_PATH,
            message: "Your Google account is now connected to Tandoor.",
            next: "You can safely return to Telegram.",
          }
        : result === "processing"
          ? {
              title: "Finishing sign-in",
              logo: GOOGLE_OAUTH_LOGO_PATH,
              message: "Google has returned you to Tandoor.",
              next: "Check Telegram in a moment for the final status.",
            }
          : {
              title: null,
              logo: GOOGLE_OAUTH_SAD_LOGO_PATH,
              message: "Tandoor wasn’t able to finish connecting your Google account.",
              next: "Return to Telegram and start again.",
            };
    this.sendOAuthCompletePage(response, state);
  }

  private sendOAuthCompletePage(
    response: ServerResponse,
    state: {
      title: string | null;
      logo: string;
      partner?: { name: (typeof MCP_SIGN_IN_NAMES)[McpSignInService]; logo: string; failed: boolean };
      message: string;
      next: string;
    },
  ): void {
    const body = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <title>${state.title ? `${state.title} · ` : ""}Tandoor</title>
    <style>
      :root {
        color-scheme: light dark;
        --page: light-dark(#fff, #050505);
        --text: light-dark(#222, #eee);
        --muted: light-dark(#666, #aaa);
        --border: light-dark(#d7d7d7, #333);
        --subtle: light-dark(#f4f4f4, #141414);
        font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-synthesis: none;
      font-size: 16px;
      line-height: 1.65;
        text-rendering: optimizeLegibility;
        -webkit-font-smoothing: antialiased;
      }
      * { box-sizing: border-box; }
      body {
      position: relative;
        margin: 0;
        background: var(--page);
        color: var(--text);
      }
      main {
      width: min(calc(100% - 40px), 800px);
      min-height: 68vh;
      margin-inline: auto;
      padding: 42px 0 64px;
      overflow-wrap: anywhere;
    }
      h1 {
      margin: 0 0 16px;
      font-size: 2em;
        font-weight: 640;
      letter-spacing: -0.055em;
      line-height: 1.25;
      }
      .logo {
      display: block;
      width: 128px;
      height: auto;
      margin: 0 0 24px;
      }
      .brand-lockup {
        display: flex;
        align-items: flex-end;
        gap: 20px;
        margin: 0 0 28px;
      }
      .brand-lockup img { width: 112px; height: 112px; object-fit: contain; }
      .brand-lockup .logo { width: 140px; height: 140px; margin: 0; }
      .brand-arrow {
        align-self: center;
        color: var(--muted);
        font-size: 2rem;
        font-weight: 300;
        line-height: 1;
      }
      @media (prefers-color-scheme: dark) {
        .partner-logo[src="/assets/${MCP_PARTNER_LOGOS.metakip}"],
        .partner-logo[src="/assets/${MCP_PARTNER_LOGOS.github}"] { filter: invert(1); }
      }
    p { margin: 0 0 16px; }
    </style>
  </head>
  <body>
  <main>
    ${state.partner
      ? `<div class="brand-lockup"><img class="partner-logo" src="${state.partner.logo}" width="112" height="112" alt="${state.partner.name}"><span class="brand-arrow" aria-hidden="true">${state.partner.failed ? "⇢" : "→"}</span><img class="logo" src="${state.logo}" width="112" height="112" alt="Tandoor"></div>`
      : `<img class="logo" src="${state.logo}" width="128" height="128" alt="Tandoor">`}
    ${state.title ? `<h1>${state.title}</h1>` : ""}
    <p>${state.message}</p>
    <p>${state.next}</p>
    </main>
  </body>
</html>`;
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    }).end(body);
  }
}
