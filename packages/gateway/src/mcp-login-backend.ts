import type { McpLoginStart } from "../../shared/src/mcp-oauth-login.js";
import type { WorkerClient } from "../../shared/src/grpc.js";
import type { McpSignInService } from "../../shared/src/mcp-config.js";
import { unary } from "./worker-client.js";

export interface McpLoginBackend {
  start(): Promise<McpLoginStart>;
  complete(request: {
    state: string;
    code: string;
    issuer: string;
    oauthError: string;
    oauthErrorDescription: string;
  }): Promise<void>;
  cancel(state: string): Promise<boolean>;
  logout(): Promise<{ wasConnected: boolean; cancelledLogin: boolean }>;
}

/** Translate worker RPC responses at the boundary, not in the Telegram flow. */
export function workerMcpLoginBackend(
  worker: WorkerClient,
  serverName: Exclude<McpSignInService, "github">,
): McpLoginBackend {
  return {
    async start() {
      const result = await unary(worker, "startMcpLogin", { serverName });
      if (!result.accepted) throw new Error(result.error || "Could not start MCP sign-in.");
      if (result.alreadyAuthorized) return { alreadyAuthorized: true };
      const { state, authorizationUrl } = result;
      if (!state || !authorizationUrl) throw new Error("The MCP server returned an incomplete sign-in response.");
      return { alreadyAuthorized: false, state, authorizationUrl };
    },
    async complete(request) {
      const result = await unary(worker, "completeMcpLogin", { ...request, serverName });
      if (!result.accepted) throw new Error(result.error || "MCP sign-in was not accepted.");
    },
    async cancel(state) {
      const result = await unary(worker, "cancelMcpLogin", { serverName, state });
      if (result.status === "unspecified") throw new Error(result.error || "Could not cancel MCP sign-in.");
      return result.status === "cancelled";
    },
    async logout() {
      const result = await unary(worker, "logoutMcp", { serverName });
      if (!result.accepted) throw new Error(result.error || `Could not disconnect ${serverName}.`);
      return { wasConnected: result.wasConnected, cancelledLogin: result.cancelledLogin };
    },
  };
}
