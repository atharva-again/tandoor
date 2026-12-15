import { join } from "node:path";
import {
  createMcpAuthProvider,
  McpOAuthAuthorizationRequiredError,
  parseWwwAuthenticate,
} from "@earendil-works/pi-mcp/oauth";
import type { TandoorConfig } from "../../shared/src/config.js";
import type { GitHubTokenRequest } from "../../shared/src/github-mcp.js";
import type { WorkerClient } from "../../shared/src/grpc.js";
import { hostedGitHubServer, parseMcpServerConfigs } from "../../shared/src/mcp-config.js";
import {
  cancelMcpOAuthLogin,
  completeMcpOAuthLogin,
  latestMcpLoginChallenge,
  logoutMcpOAuth,
  startMcpOAuthLogin,
  type McpLoginChallenge,
  type McpOAuthClient,
} from "../../shared/src/mcp-oauth-login.js";
import { FileMcpOAuthStore, mcpOAuthStorePath } from "../../shared/src/mcp-oauth-store.js";
import { scopeSlug, type WorkerScope } from "../../shared/src/scope.js";
import type { McpLoginBackend } from "./mcp-login-backend.js";
import { unary } from "./worker-client.js";

const GITHUB_AUTH_METADATA = new URL("https://github.com/.well-known/oauth-authorization-server/login/oauth");

async function reloadGitHubMcp(worker: WorkerClient): Promise<void> {
  const result = await unary(worker, "reloadGitHubMcp", {}, { timeoutMs: 25_000 });
  if (!result.accepted) throw new Error(result.message || "Could not reload GitHub tools.");
}

/** GitHub's app credentials and refresh tokens never enter a worker container. */
export class GitHubMcpAuth {
  private readonly app: {
    serverUrl: string;
    clientId: string;
    clientSecret: string;
    scope?: string;
  } | undefined;
  private readonly loginChallenges = new Map<string, McpLoginChallenge>();
  private readonly initializedWorkers = new WeakMap<WorkerClient, Promise<void>>();

  constructor(private readonly config: Pick<TandoorConfig, "allowedUserIds" | "dataDir" | "mcpOAuthRedirectUri" | "mcpServersJson">) {
    const server = hostedGitHubServer(parseMcpServerConfigs(config.mcpServersJson));
    const oauth = server?.config.oauth;
    if (!server || !oauth?.clientId || !oauth.clientSecret) return;
    this.app = {
      serverUrl: new URL(server.config.url).href,
      clientId: oauth.clientId,
      clientSecret: oauth.clientSecret,
      ...(oauth.scope !== undefined ? { scope: oauth.scope } : {}),
    };
  }

  assertConfigured(): void {
    if (!this.app) {
      throw new Error("GitHub sign-in requires a GitHub OAuth client for the hosted MCP server.");
    }
  }

  async initializeWorker(worker: WorkerClient): Promise<void> {
    if (!this.app) return;
    // The caller attaches the integration stream before requesting discovery.
    let discovery = this.initializedWorkers.get(worker);
    if (!discovery) {
      discovery = reloadGitHubMcp(worker).catch(() => {
        this.initializedWorkers.delete(worker);
        console.warn("Could not initialize GitHub tools for a worker.");
      });
      this.initializedWorkers.set(worker, discovery);
    }
    await discovery;
  }

  loginBackend(scope: WorkerScope, worker: WorkerClient): McpLoginBackend {
    const client = this.client(scope);
    const challenges = this.loginChallenges;
    const reload = () => reloadGitHubMcp(worker).catch(() => console.warn("Could not reload GitHub tools after an OAuth change."));
    return {
      async start(intent) {
        const result = await startMcpOAuthLogin(client, intent, { offerWithoutGrant: true, request: challenges.get(scope.id) })
          .catch(() => { throw new Error("Could not start GitHub sign-in. Check the OAuth app configuration and try again."); });
        if (result.kind === "authorized") await reload();
        return result;
      },
      async complete({ state, code, issuer, oauthError, oauthErrorDescription }) {
        try {
          if (oauthError) throw new Error(oauthErrorDescription || oauthError);
          await completeMcpOAuthLogin(client, { state, code, ...(issuer ? { iss: issuer } : {}) })
            .catch(() => { throw new Error("GitHub could not finish sign-in. Start it again in Telegram."); });
        } catch (error) {
          await cancelMcpOAuthLogin(client.store, state).catch(() => undefined);
          throw error;
        }
        challenges.delete(scope.id);
        await reload();
      },
      cancel: (state) => cancelMcpOAuthLogin(client.store, state),
      async logout() {
        const result = await logoutMcpOAuth(client.store);
        challenges.delete(scope.id);
        await reload();
        return result;
      },
    };
  }

  async tokenForWorker(scope: WorkerScope, payloadJson: string): Promise<string> {
    if (!this.config.allowedUserIds.has(scope.id)) throw new Error("This GitHub account is not available to the worker.");
    const request = parseTokenRequest(JSON.parse(payloadJson));
    if (!this.app) return "null";

    const client = this.client(scope);
    const provider = createMcpAuthProvider({ ...client, settings: () => client.settings, onChallenge: () => {} });
    const rejectedToken = request?.rejectedToken ?? undefined;
    try {
      if (request) {
        const { error, scope: requestedScope } = parseWwwAuthenticate(request.challenge);
        if (error === "insufficient_scope") {
          this.loginChallenges.set(scope.id, {
            rejectedToken,
            challenge: { error, ...(requestedScope ? { scope: requestedScope } : {}) },
          });
          return "null";
        }
        // Never use a worker-supplied URL or discovery document for a gateway-owned secret.
        await provider.onUnauthorized!({
          serverUrl: new URL(client.serverUrl),
          fetch: globalThis.fetch,
          response: new Response(null, { status: 401 }),
          ...(rejectedToken === undefined ? {} : { token: rejectedToken }),
        });
      }
      return JSON.stringify(await provider.token() ?? null);
    } catch (error) {
      if (error instanceof McpOAuthAuthorizationRequiredError) {
        this.loginChallenges.set(scope.id, latestMcpLoginChallenge(this.loginChallenges.get(scope.id), {
          rejectedToken,
          challenge: {},
        }));
        return "null";
      }
      throw new Error("Could not load the GitHub access token.");
    }
  }

  private client(scope: WorkerScope): McpOAuthClient {
    if (!this.app) {
      throw new Error("GitHub sign-in requires a GitHub OAuth client for the hosted MCP server.");
    }
    const { serverUrl, clientId, clientSecret, scope: requestedScope } = this.app;
    const redirectUrl = this.config.mcpOAuthRedirectUri;
    const dataDir = join(this.config.dataDir, "gateway", "scopes", scopeSlug(scope));
    return {
      serverUrl,
      clientName: "Tandoor",
      redirectUrl,
      settings: {
        authServerMetadataUrl: GITHUB_AUTH_METADATA,
        ...(requestedScope !== undefined ? { scope: requestedScope } : {}),
      },
      store: new FileMcpOAuthStore(mcpOAuthStorePath(dataDir, "github", serverUrl), {
        serverUrl,
        information: {
          client_id: clientId,
          client_secret: clientSecret,
          // GitHub requires credentials in the body but omits the method from discovery.
          token_endpoint_auth_method: "client_secret_post",
          redirect_uris: [redirectUrl],
        },
      }),
    };
  }
}

function parseTokenRequest(value: unknown): GitHubTokenRequest {
  if (value === null) return null;
  if (typeof value === "object" && value && "rejectedToken" in value && "challenge" in value) {
    const { rejectedToken, challenge } = value;
    if ((rejectedToken === null || typeof rejectedToken === "string") &&
        (challenge === null || typeof challenge === "string")) {
      return { rejectedToken, challenge };
    }
  }
  throw new Error("Invalid GitHub token request.");
}
