import {
  completeMcpSignIn,
  startMcpSignIn,
  type McpOAuthSettings,
  type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import type { McpLoginIntent } from "./integration-connect.js";
import type { FileMcpOAuthStore } from "./mcp-oauth-store.js";

export const MCP_LOGIN_TTL_MS = 9 * 60_000;

export type McpLoginStart =
  | { kind: "authorized" }
  | { kind: "no_offer" }
  | { kind: "redirect"; authorizationUrl: string; state: string };

export interface McpLoginChallenge {
  rejectedToken: string | undefined;
  challenge: OAuthChallenge;
}

export function latestMcpLoginChallenge(
  previous: McpLoginChallenge | undefined,
  next: McpLoginChallenge,
): McpLoginChallenge {
  // A generic 401 must not erase a request for more permissions on the same grant.
  if (previous?.challenge.error === "insufficient_scope" &&
    previous.rejectedToken === next.rejectedToken && next.challenge.error !== "insufficient_scope") {
    return previous;
  }
  return next;
}

export type McpOAuthClient = {
  serverUrl: string;
  clientName: string;
  redirectUrl: string;
  settings: McpOAuthSettings;
  store: FileMcpOAuthStore;
};

export async function startMcpOAuthLogin(
  client: McpOAuthClient,
  intent: McpLoginIntent,
  { offerWithoutGrant, request }: { offerWithoutGrant: boolean; request: McpLoginChallenge | undefined },
): Promise<McpLoginStart> {
  const { store } = client;
  return store.withSignInLock(() =>
    // Interactive sign-in and transport refresh share the same grant.
    store.withRefreshLock(async () => {
      const grant = await store.load();
      const token = grant?.tokens?.access_token;
      const challenge = request && request.rejectedToken === token ? request.challenge : undefined;
      if (intent === "if_required" && challenge?.error !== "insufficient_scope") {
        // A failed refresh during an outage can surface as an auth challenge too.
        if (grant?.tokens?.refresh_token) return { kind: "no_offer" };
        const expiresAt = grant?.tokensExpireAt;
        const needsGrant = token ? expiresAt !== undefined && expiresAt <= Date.now() : offerWithoutGrant;
        if (!challenge && !needsGrant) return { kind: "no_offer" };
      }
      await store.clearPending();
      const result = await startMcpSignIn({ ...client, ...(challenge ? { challenge } : {}) });
      if (result.kind === "authorized") return result;
      await store.savePending({ authorization: result, expiresAt: Date.now() + MCP_LOGIN_TTL_MS });
      return { kind: "redirect", authorizationUrl: result.authorizationUrl, state: result.state };
    }),
  );
}

export async function completeMcpOAuthLogin(
  client: McpOAuthClient,
  response: { state: string; code: string; iss?: string },
): Promise<void> {
  const { store } = client;
  await store.withSignInLock(async () => {
    const pending = await store.readPending();
    if (!pending || pending.authorization.state !== response.state || Date.now() > pending.expiresAt) {
      throw new Error("This MCP sign-in expired or is no longer active. Start it again.");
    }
    await store.withRefreshLock(async () => {
      await completeMcpSignIn({ ...client, authorization: pending.authorization, response });
      await store.clearPending();
    });
  });
}

export async function cancelMcpOAuthLogin(store: FileMcpOAuthStore, state: string): Promise<boolean> {
  return store.withSignInLock(async () => {
    const pending = await store.readPending();
    if (!pending || (state && pending.authorization.state !== state)) return false;
    await store.clearPending();
    return true;
  });
}

export async function logoutMcpOAuth(store: FileMcpOAuthStore): Promise<{ wasConnected: boolean; cancelledLogin: boolean }> {
  return store.withSignInLock(() =>
    store.withRefreshLock(async () => {
      const state = await store.load();
      const cancelledLogin = (await store.readPending()) !== undefined;
      await store.clearPending();
      if (!state) return { wasConnected: false, cancelledLogin };

      const { tokens, tokensExpireAt: _expiry, codeVerifier: _verifier, oauthState: _state, ...credentials } = state;
      await store.save(credentials);
      return { wasConnected: tokens !== undefined, cancelledLogin };
    }),
  );
}
