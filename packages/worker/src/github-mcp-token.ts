import type { AuthProvider } from "@earendil-works/pi-mcp";
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { GITHUB_MCP_TOKEN_OPERATION, GITHUB_MCP_TOKEN_SERVICE, type GitHubTokenRequest } from "../../shared/src/github-mcp.js";
import type { WorkerScope } from "../../shared/src/scope.js";
import type { IntegrationRequestBroker } from "./integration-broker.js";

export function createGitHubTokenProvider(scope: WorkerScope, broker: IntegrationRequestBroker): AuthProvider {
  const token = async (request: GitHubTokenRequest): Promise<string> => {
    const result = await broker.request({
      conversationKey: "", // Connection discovery and refresh need no active Telegram conversation.
      actorId: scope.id,
      integrationId: GITHUB_MCP_TOKEN_SERVICE,
      operation: GITHUB_MCP_TOKEN_OPERATION,
      payloadJson: JSON.stringify(request),
      targetScope: "service",
    }, AbortSignal.timeout(10_000));
    if (!result.accepted) throw new Error(result.error || "Could not load the GitHub access token.");
    const value: unknown = JSON.parse(result.payloadJson);
    if (value === null) throw new McpOAuthAuthorizationRequiredError();
    if (typeof value !== "string" || !value) throw new Error("Invalid GitHub access token response.");
    return value;
  };

  return {
    token: () => token(null),
    onUnauthorized: async ({ response, token: rejectedToken }) => {
      await token({ rejectedToken: rejectedToken ?? null, challenge: response.headers.get("www-authenticate") });
    },
  };
}
