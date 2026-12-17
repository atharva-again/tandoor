import type { IntegrationRequest } from "../../shared/src/grpc.js";
import type { WorkerScope } from "../../shared/src/scope.js";
import { GITHUB_MCP_TOKEN_OPERATION, GITHUB_MCP_TOKEN_SERVICE } from "../../shared/src/github-mcp.js";
import { INTEGRATION_CONNECT_OPERATION, INTEGRATION_CONNECT_SERVICE } from "../../shared/src/integration-connect.js";
import { isScheduleOperation } from "../../shared/src/scheduling-contract.js";
import { BROWSER_OPERATIONS, BROWSER_SERVICE } from "../../shared/src/browser-contract.js";
import { SIGN_IN_RETRY_OPERATION } from "../../shared/src/sign-in-retry.js";

export function validateIntegrationRequest(
  sourceScope: WorkerScope,
  request: IntegrationRequest,
): void {
  const conversationPrefix = `telegram:user:${sourceScope.id}:`;
  const gitHubToken = request.targetScope === "service" && request.integrationId === GITHUB_MCP_TOKEN_SERVICE &&
    request.operation === GITHUB_MCP_TOKEN_OPERATION && request.conversationKey === "";
  if (!gitHubToken && !request.conversationKey.startsWith(conversationPrefix)) {
    throw new Error("The integration request does not match this conversation's worker.");
  }
  if (!/^\d{1,20}$/.test(request.actorId)) {
    throw new Error("The Telegram sender could not be verified.");
  }
  if (request.actorId !== sourceScope.id) throw new Error("The integration sender does not own this worker.");
  if (
    !/^[a-z][a-z0-9_-]{0,63}$/.test(request.integrationId) ||
    !/^[a-z][a-z0-9_-]{0,63}$/.test(request.operation) ||
    request.payloadJson.length > 2 * 1024 * 1024
  ) {
    throw new Error("The integration request is invalid.");
  }
  try {
    JSON.parse(request.payloadJson);
  } catch {
    throw new Error("The integration request payload is invalid.");
  }

  if (request.targetScope === "service") {
    const contextWebRequest =
      request.integrationId === "context_web" && ["find", "fetch"].includes(request.operation);
    const schedulingRequest =
      request.integrationId === "tandoor_scheduling" && isScheduleOperation(request.operation);
    const connectRequest = request.integrationId === INTEGRATION_CONNECT_SERVICE &&
      (request.operation === INTEGRATION_CONNECT_OPERATION || request.operation === SIGN_IN_RETRY_OPERATION);
    const browserRequest = request.integrationId === BROWSER_SERVICE &&
      BROWSER_OPERATIONS.some((operation) => operation === request.operation);
    if (!contextWebRequest && !schedulingRequest && !gitHubToken && !connectRequest && !browserRequest) {
      throw new Error("The requested service integration is not available.");
    }
    return;
  }
  throw new Error("Only gateway-owned services use this integration channel.");
}
