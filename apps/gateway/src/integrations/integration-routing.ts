import type { IntegrationRequest } from "@tandoor/protocol";
import type { WorkerScope } from "@tandoor/shared/scope";

const INTEGRATION_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

export type IntegrationInput = Readonly<Pick<IntegrationRequest, "actorId" | "conversationKey"> & { payload: unknown }>;

export type IntegrationHandler = (scope: WorkerScope, request: IntegrationInput, signal: AbortSignal) => Promise<string>;

export interface ServiceIntegration {
  readonly operations: Readonly<Record<string, IntegrationHandler>>;
  readonly conversation: "telegram" | "none";
}

export function dispatchIntegration(
  services: ReadonlyMap<string, ServiceIntegration>,
  scope: WorkerScope,
  request: IntegrationRequest,
): Promise<string> {
  const { actorId, conversationKey, integrationId, operation, payloadJson } = request;
  const service = services.get(integrationId);
  const matchesConversation = service?.conversation === "none"
    ? conversationKey === ""
    : conversationKey.startsWith(`telegram:user:${scope.id}:`);
  if (!matchesConversation) {
    throw new Error("The integration request does not match this conversation's worker.");
  }
  if (!/^\d{1,20}$/.test(actorId)) {
    throw new Error("The Telegram sender could not be verified.");
  }
  if (actorId !== scope.id) throw new Error("The integration sender does not own this worker.");
  if (!INTEGRATION_NAME.test(integrationId) || !INTEGRATION_NAME.test(operation) || payloadJson.length > 2 * 1024 * 1024) {
    throw new Error("The integration request is invalid.");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    // Don't expose worker payload fragments from the JSON parser in the RPC response.
    throw new Error("The integration request payload is invalid.");
  }

  if (request.targetScope !== "service") {
    throw new Error("Only gateway-owned services use this integration channel.");
  }
  if (!service) throw new Error("This service integration is unavailable.");
  const { operations } = service;
  const handler = Object.hasOwn(operations, operation) ? operations[operation] : undefined;
  if (!handler) throw new Error("The requested service integration is not available.");
  return handler(scope, { actorId, conversationKey, payload }, AbortSignal.timeout(100_000));
}
