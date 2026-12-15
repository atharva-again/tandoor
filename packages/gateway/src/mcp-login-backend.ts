import type { McpLoginStart } from "../../shared/src/mcp-oauth-login.js";
import type { WorkerClient } from "../../shared/src/grpc.js";
import type { McpSignInService } from "../../shared/src/mcp-config.js";
import type { McpLoginIntent } from "../../shared/src/integration-connect.js";
import { unary } from "./worker-client.js";

export interface McpLoginBackend {
  start(intent: McpLoginIntent): Promise<McpLoginStart>;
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
    async start(intent) {
      const { accepted, error, status, state, authorizationUrl } = await unary(worker, "startMcpLogin", { serverName, intent });
      if (!accepted) throw new Error(error || "Could not start MCP sign-in.");
      if (status === "authorized" || status === "no_offer") return { kind: status };
      if (status !== "redirect" || !state || !authorizationUrl) {
        throw new Error("The MCP server returned an incomplete sign-in response.");
      }
      return { kind: status, state, authorizationUrl };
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
