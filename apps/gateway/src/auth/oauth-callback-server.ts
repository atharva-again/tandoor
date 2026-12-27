import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import type { TandoorConfig } from "@tandoor/shared/config";
import { isMcpServerCallbackPath, MCP_CLIENT_LOGO_PATH, mcpClientMetadata } from "@tandoor/shared/mcp-client-metadata";
import {
  GOOGLE_OAUTH_CALLBACK_PATH,
  GOOGLE_OAUTH_COMPLETE_PATH,
  GOOGLE_OAUTH_OPEN_PATH,
  MCP_OAUTH_CALLBACK_PATH,
  MCP_OAUTH_COMPLETE_PATH,
  MCP_OAUTH_OPEN_PATH,
} from "@tandoor/shared/config";
import { isMcpServerName, mcpServerDisplayName } from "@tandoor/shared/mcp-config";
import type { BrowserApp } from "../browser/browser-app.js";

const TANDOOR_LOGO_PATH = "/assets/tandoor-logo.png";
const TANDOOR_SAD_LOGO_PATH = "/assets/tandoor-logo-sad-v2.png";

type OAuthAssetRoute = {
  kind: "asset";
  asset: URL;
  contentType: string;
  cacheControl?: string;
};

type OAuthRequestRoute = OAuthAssetRoute | {
  kind: "google" | "mcp";
  action: "open" | "callback" | "complete";
} | { kind: "mcp"; action: "client"; document: Record<string, unknown> };

function brandAsset(filename: string): URL {
  return new URL(import.meta.resolve(`@tandoor/brand/assets/${filename}`));
}

const OAUTH_ROUTES = new Map<string, OAuthRequestRoute>([
  [GOOGLE_OAUTH_OPEN_PATH, { kind: "google", action: "open" }],
  [GOOGLE_OAUTH_CALLBACK_PATH, { kind: "google", action: "callback" }],
  [GOOGLE_OAUTH_COMPLETE_PATH, { kind: "google", action: "complete" }],
  [MCP_OAUTH_OPEN_PATH, { kind: "mcp", action: "open" }],
  [MCP_OAUTH_CALLBACK_PATH, { kind: "mcp", action: "callback" }],
  [MCP_OAUTH_COMPLETE_PATH, { kind: "mcp", action: "complete" }],
  [MCP_CLIENT_LOGO_PATH, { kind: "asset", asset: brandAsset("apple-touch-icon.png"), contentType: "image/png" }],
  [TANDOOR_LOGO_PATH, { kind: "asset", asset: brandAsset("tandoor-logo.png"), contentType: "image/png" }],
  [TANDOOR_SAD_LOGO_PATH, { kind: "asset", asset: brandAsset("tandoor-logo-sad.png"), contentType: "image/png", cacheControl: "no-store" }],
]);

function oauthRoute(path: string, mcpRedirectUri: string): OAuthRequestRoute | undefined {
  const route = OAUTH_ROUTES.get(path);
  if (route) return route;
  if (isMcpServerCallbackPath(path)) return { kind: "mcp", action: "callback" };
  const document = mcpClientMetadata(path, mcpRedirectUri);
  return document && { kind: "mcp", action: "client", document };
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
    getServerName(state: string): string | undefined;
  };
}

export class OAuthCallbackServer<T extends GoogleOAuthSession> {
  private server: Server | undefined;

  constructor(private readonly options: OAuthCallbackOptions<T>) {}

  async start(): Promise<void> {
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
      route = oauthRoute(path, this.options.config.mcpOAuthRedirectUri);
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
    if (route.kind === "mcp" && route.action === "client") {
      response.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      }).end(JSON.stringify(route.document));
      return;
    }
    if (route.kind === "mcp" && route.action === "complete") {
      this.sendCompletePage(response, url.searchParams.get("result"), url.searchParams.get("service"));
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
      this.sendCompletePage(response, url.searchParams.get("result"), "google");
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
    serverName?: string,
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
      route = oauthRoute(new URL(requestTarget, "http://callback.invalid").pathname, this.options.config.mcpOAuthRedirectUri);
    } catch {
      route = undefined;
    }
    if (route?.kind === "mcp") this.redirectMcpResult(response, "failed");
    else if (route?.kind === "google") this.redirectResult(response, "failed");
    else response.writeHead(404, { "Cache-Control": "no-store" }).end("Not found.");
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

  private sendCompletePage(response: ServerResponse, result: string | null, service: string | null): void {
    const name = isMcpServerName(service) ? mcpServerDisplayName(service) : "your account";
    const state = result === "success"
      ? { failed: false, message: `Tandoor is now connected to ${name}.`, next: "You can safely return to Telegram." }
      : result === "processing"
        ? { failed: false, message: `Tandoor is still connecting to ${name}.`, next: "Check Telegram in a moment for the final status." }
        : { failed: true, message: `Tandoor couldn’t connect to ${name}.`, next: "Return to Telegram and start the sign-in again." };
    const logo = state.failed ? TANDOOR_SAD_LOGO_PATH : TANDOOR_LOGO_PATH;
    const body = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <title>Tandoor</title>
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
      .logo {
      display: block;
      width: 128px;
      height: auto;
      margin: 0 0 24px;
      }
    p { margin: 0 0 16px; }
    </style>
  </head>
  <body>
  <main>
    <img class="logo" src="${logo}" width="128" height="128" alt="Tandoor">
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
