import { isMcpServerName } from "./mcp-config.js";
import { isRecord } from "./validation.js";

export const INTEGRATION_CONNECT_SERVICE = "tandoor_connect";
export const INTEGRATION_CONNECT_OPERATION = "offer_login";
/** The worker dropped a server, so any sign-in the gateway still offers for it is obsolete. */
export const INTEGRATION_FORGET_OPERATION = "forget_login";
export const INTEGRATION_SIGN_OUT_OPERATION = "sign_out";
export const MCP_LOGIN_INTENTS = ["explicit", "if_required"] as const;
export type McpLoginIntent = (typeof MCP_LOGIN_INTENTS)[number];
/** Describes the request to continue once the user approves access. */
export const WAITING_TASK_LIMIT = 500;
export type IntegrationConnectStatus = "sent" | "connected" | "no_offer" | "unconfirmed";

export function parseMcpLoginIntent(value: unknown): McpLoginIntent {
  const intent = MCP_LOGIN_INTENTS.find((intent) => intent === value);
  if (intent === undefined) throw new Error("Invalid MCP sign-in intent.");
  return intent;
}

export function parseIntegrationConnectRequest(value: unknown) {
  if (!isRecord(value)) throw new Error("Invalid integration sign-in request.");
  const integration = parseIntegrationName(value);
  const intent = parseMcpLoginIntent(value.intent);
  const { waitingTask, replyTo } = value;
  if (waitingTask !== undefined && (typeof waitingTask !== "string" || waitingTask.length > WAITING_TASK_LIMIT)) {
    throw new Error("Invalid waiting task.");
  }
  // The request whose reply the sign-in button replaces.
  if (replyTo !== undefined && (typeof replyTo !== "string" || replyTo.length > 180 || !replyTo.startsWith("telegram:"))) {
    throw new Error("Invalid sign-in reply target.");
  }
  const task = waitingTask?.trim();
  return { integration, intent, ...(replyTo ? { replyTo } : {}), ...(task ? { waitingTask: task } : {}) };
}

export function parseIntegrationName(value: unknown): string {
  if (!isRecord(value) || !isMcpServerName(value.integration)) throw new Error("Invalid MCP server name.");
  return value.integration;
}

export function parseIntegrationSignOutResult(value: unknown): { wasConnected: boolean } {
  if (!isRecord(value) || typeof value.wasConnected !== "boolean") {
    throw new Error("The gateway returned an invalid sign-out result.");
  }
  return { wasConnected: value.wasConnected };
}

export function parseIntegrationConnectStatus(value: unknown): IntegrationConnectStatus {
  if (value === "sent" || value === "connected" || value === "no_offer" || value === "unconfirmed") return value;
  throw new Error("The gateway returned an invalid integration sign-in status.");
}
