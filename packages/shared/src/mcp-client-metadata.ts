import type { McpClientMetadataDocuments } from "@earendil-works/pi-mcp/oauth";
import { MCP_OAUTH_CALLBACK_PATH } from "./config.js";

export const MCP_CLIENT_NAME = "Tandoor";
export const MCP_CLIENT_LOGO_PATH = "/assets/tandoor-icon.png";

const BASE_PATH = MCP_OAUTH_CALLBACK_PATH.slice(0, MCP_OAUTH_CALLBACK_PATH.lastIndexOf("/"));
// Without the `iss` response parameter, pi-mcp uses a document and callback path specific to one MCP server.
const SERVER_ID = "[A-Za-z0-9_-]{12}";
const DOCUMENT_PATH = new RegExp(`^${BASE_PATH}(?:/(${SERVER_ID}))?/client\\.json$`);
const SERVER_CALLBACK_PATH = new RegExp(`^${MCP_OAUTH_CALLBACK_PATH}/${SERVER_ID}$`);

/** Public documents that identify Tandoor to OAuth providers, in place of registering with each one that supports them. */
export function mcpClientMetadataDocuments(redirectUrl: string): McpClientMetadataDocuments {
  return {
    baseUrl: new URL(BASE_PATH, redirectUrl).href,
    listsRedirectUrl: (url) => url === redirectUrl,
  };
}

export function isMcpServerCallbackPath(path: string): boolean {
  return SERVER_CALLBACK_PATH.test(path);
}

/** The document served at `path`, or undefined when `path` is not one. It holds nothing private. */
export function mcpClientMetadata(path: string, redirectUrl: string): Record<string, unknown> | undefined {
  const match = DOCUMENT_PATH.exec(path);
  if (!match) return undefined;
  const id = match[1];
  return {
    client_id: new URL(path, redirectUrl).href,
    client_name: MCP_CLIENT_NAME,
    logo_uri: new URL(MCP_CLIENT_LOGO_PATH, redirectUrl).href,
    redirect_uris: [id ? `${redirectUrl}/${id}` : redirectUrl],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}
