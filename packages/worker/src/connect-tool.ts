import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, oneOf } from "@earendil-works/pi-schema";
import {
  CONNECTABLE_INTEGRATIONS, INTEGRATION_CONNECT_OPERATION, INTEGRATION_CONNECT_SERVICE,
  MCP_LOGIN_INTENTS, parseIntegrationConnectStatus,
} from "../../shared/src/integration-connect.js";
import { MCP_SIGN_IN_NAMES } from "../../shared/src/mcp-config.js";
import { telegramContextForRun } from "./actor-context.js";
import type { GatewayIntegrationClient } from "./integration-client.js";

const CONNECTION_GUIDANCE = `Use connect_tool with intent "explicit" only when the user asks to sign in or connect an integration. For other interactive requests that need account access (such as private GitHub pull requests or creating a Metakip page), look for the relevant tool first. If it's missing or reports an authentication or permissions challenge, use connect_tool once with intent "if_required", even if an earlier turn said the account was connected. Current account state can change outside the conversation. Don't infer it from tool availability or chat history.

If a sign-in button was sent, tell the user why access is useful and ask them to retry after approving. Do not claim the original request will resume automatically. If no button was sent, don't claim the user is connected or disconnected without confirmation; help in chat where possible. Don't start sign-in for public information, for a generic failure from an available tool, or from a scheduled run.

Respect the user's requested delivery format and any decision not to connect. If they ask for the full answer in Telegram, provide it there, even if it is long. Don't offer a connection merely to move that answer elsewhere or repeat a declined offer.`;

export function createConnectTool(integrationClient: GatewayIntegrationClient) {
  const connect = defineTool({
    name: "connect_tool",
    description: 'Check current account state and send a fresh sign-in button if appropriate. Use "explicit" only when the user asks to connect; otherwise use "if_required" so a button is sent only when sign-in is needed. Does not wait for approval or resume the request.',
    parameters: obj({ integration: oneOf(CONNECTABLE_INTEGRATIONS), intent: oneOf(MCP_LOGIN_INTENTS) }),
    replay: "unsafe",
    executionMode: "sequential",
    async execute({ integration, intent }, api, context) {
      const status = await integrationClient.execute(
        await telegramContextForRun(api, context, { interactiveOnly: true }),
        INTEGRATION_CONNECT_SERVICE,
        INTEGRATION_CONNECT_OPERATION,
        { integration, intent },
        parseIntegrationConnectStatus,
        context.abortSignal,
      );
      const name = MCP_SIGN_IN_NAMES[integration];
      const text = {
        sent: `A fresh Connect ${name} button was sent separately. The user must approve access.`,
        connected: `${name} is already authorized. Check whether the integration tool is available.`,
        no_offer: `No ${name} sign-in requirement was confirmed. No button was sent. This does not establish that ${name} tools are available.`,
      }[status];
      return { output: [{ type: "text", text }] };
    },
  });
  return defineExtension({
    name: "tandoor-connect-tool",
    sections: [section("integration_connections", () => CONNECTION_GUIDANCE)],
    tools: [connect],
  });
}
