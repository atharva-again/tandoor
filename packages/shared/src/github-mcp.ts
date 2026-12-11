export const GITHUB_MCP_TOKEN_SERVICE = "github_mcp";
export const GITHUB_MCP_TOKEN_OPERATION = "access_token";

export type GitHubTokenRequest = null | {
  rejectedToken: string | null;
  challenge: string | null;
};
