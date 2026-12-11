import {
  completeMcpSignIn,
  startMcpSignIn,
  type McpOAuthSettings,
  type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import type { FileMcpOAuthStore } from "./mcp-oauth-store.js";

export const MCP_LOGIN_TTL_MS = 9 * 60_000;

export type McpLoginStart =
  | { alreadyAuthorized: true }
  | { alreadyAuthorized: false; authorizationUrl: string; state: string };

export type McpOAuthClient = {
  serverUrl: string;
  clientName: string;
  redirectUrl: string;
  settings: McpOAuthSettings;
  store: FileMcpOAuthStore;
};

export async function startMcpOAuthLogin(client: McpOAuthClient, challenge?: OAuthChallenge): Promise<McpLoginStart> {
  const { store } = client;
  return store.withSignInLock(() =>
    // Interactive sign-in and transport refresh share the same grant.
    store.withRefreshLock(async () => {
      await store.clearPending();
      const result = await startMcpSignIn({ ...client, ...(challenge ? { challenge } : {}) });
      if (result.kind === "authorized") return { alreadyAuthorized: true };
      await store.savePending({ authorization: result, expiresAt: Date.now() + MCP_LOGIN_TTL_MS });
      return { alreadyAuthorized: false, authorizationUrl: result.authorizationUrl, state: result.state };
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
