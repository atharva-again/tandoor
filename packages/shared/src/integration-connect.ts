import { MCP_SIGN_IN_NAMES, type McpSignInService } from "./mcp-config.js";

export const INTEGRATION_CONNECT_SERVICE = "tandoor_connect";
export const INTEGRATION_CONNECT_OPERATION = "offer_login";
export const MCP_LOGIN_INTENTS = ["explicit", "if_required"] as const;
export type McpLoginIntent = (typeof MCP_LOGIN_INTENTS)[number];
export type IntegrationConnectStatus = "sent" | "connected" | "no_offer";

function isConnectableIntegration(value: unknown): value is McpSignInService {
  return typeof value === "string" && Object.hasOwn(MCP_SIGN_IN_NAMES, value);
}

export const CONNECTABLE_INTEGRATIONS = Object.keys(MCP_SIGN_IN_NAMES).filter(isConnectableIntegration);

export function parseMcpLoginIntent(value: unknown): McpLoginIntent {
  const intent = MCP_LOGIN_INTENTS.find((intent) => intent === value);
  if (intent === undefined) throw new Error("Invalid MCP sign-in intent.");
  return intent;
}

export function parseIntegrationConnectRequest(value: unknown) {
  if (typeof value !== "object" || value === null || !("integration" in value) || !("intent" in value)) {
    throw new Error("Invalid integration sign-in request.");
  }
  const { integration, intent } = value;
  if (!isConnectableIntegration(integration)) throw new Error("This integration does not support sign-in from chat.");
  return { integration, intent: parseMcpLoginIntent(intent) };
}

export function parseIntegrationConnectStatus(value: unknown): IntegrationConnectStatus {
  if (value === "sent" || value === "connected" || value === "no_offer") return value;
  throw new Error("The gateway returned an invalid integration sign-in status.");
}
