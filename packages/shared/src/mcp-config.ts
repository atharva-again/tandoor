import { isRecord } from "./validation.js";
import {
  mcpNamespace,
  validateMcpServerConfig,
  type McpServerConfigResult,
} from "@earendil-works/pi-mcp";

export type ValidMcpServerConfig = Extract<McpServerConfigResult, { kind: "stdio" | "http" }>;
export type HttpMcpServerConfig = Extract<ValidMcpServerConfig, { kind: "http" }>;

export const MCP_SIGN_IN_NAMES = {
  metakip: "Metakip",
  github: "GitHub",
  cloudflare: "Cloudflare",
  posthog: "PostHog",
} as const;
export type McpSignInService = keyof typeof MCP_SIGN_IN_NAMES;

const CLOUDFLARE_MCP_URL = "https://mcp.cloudflare.com/mcp";
export const POSTHOG_MCP_URL = "https://mcp.posthog.com/mcp";
export const METAKIP_MCP_URL = "https://mcp.metakip.com/mcp";

const BUILT_IN_MCP_SERVERS = {
  metakip: {
    type: "http",
    url: METAKIP_MCP_URL,
    oauth: { scope: "offline_access pages:read pages:comment pages:write" },
  },
  cloudflare: {
    type: "http",
    url: CLOUDFLARE_MCP_URL,
    oauth: { scope: "offline_access user:read account:read" },
  },
  posthog: {
    type: "http",
    url: POSTHOG_MCP_URL,
  },
};

export function hostedGitHubServer(servers: ReadonlyMap<string, ValidMcpServerConfig>): HttpMcpServerConfig | undefined {
  const server = servers.get("github");
  if (server?.kind === "http" && new URL(server.config.url).origin === "https://api.githubcopilot.com") return server;
  return undefined;
}

export function workerMcpServersJson(raw: string | undefined): string | undefined {
  const entries = readMcpEntries(raw);
  const github = entries.github;
  if (!isRecord(github)) return raw;
  // Project the worker-facing fields explicitly; do not copy OAuth settings.
  const { type, url, command, args, cwd, enabled, description, timeout } = github;
  return JSON.stringify({
    mcpServers: { ...entries, github: { type, url, command, args, cwd, enabled, description, timeout } },
  });
}

function readMcpEntries(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error("TANDOOR_MCP_SERVERS_JSON must contain valid JSON.", { cause: error });
  }
  if (!isRecord(parsed)) {
    throw new Error("TANDOOR_MCP_SERVERS_JSON must be an object with an mcpServers object.");
  }
  if (!isRecord(parsed.mcpServers)) {
    throw new Error("TANDOOR_MCP_SERVERS_JSON must contain an mcpServers object keyed by server name.");
  }
  return parsed.mcpServers;
}

export function parseMcpServerConfigs(raw: string | undefined): Map<string, ValidMcpServerConfig> {
  const entries = { ...BUILT_IN_MCP_SERVERS, ...readMcpEntries(raw) };

  const servers = new Map<string, ValidMcpServerConfig>();
  const namespaces = new Map<string, string>();
  for (const [name, entry] of Object.entries(entries)) {
    if (name.length > 64) {
      throw new Error(`MCP server name "${name}" is too long; names must be at most 64 characters.`);
    }
    const result = validateMcpServerConfig(name, entry);
    if (result.kind === "invalid") throw new Error(result.error);
    const url = result.kind === "http" ? new URL(result.config.url) : undefined;
    if (url?.protocol === "http:" && !isLoopbackHost(url.hostname)) {
      throw new Error(
        `MCP server "${name}": remote HTTP servers must use HTTPS; plain HTTP is allowed only on localhost.`,
      );
    }
    if (result.kind === "stdio" && result.config.oauth !== undefined) {
      throw new Error(`MCP server "${name}": OAuth is supported only for Streamable HTTP servers.`);
    }
    if (result.kind === "stdio" && result.config.env !== undefined) {
      throw new Error(`MCP server "${name}": static stdio environment values are not supported.`);
    }
    if (result.kind === "http" && result.config.headers !== undefined) {
      throw new Error(`MCP server "${name}": static HTTP headers are not supported; use OAuth instead.`);
    }
    if (result.config.enabled === false) continue;
    if (name === "cloudflare" && url?.href !== CLOUDFLARE_MCP_URL) {
      throw new Error(`MCP server "cloudflare" is reserved for ${CLOUDFLARE_MCP_URL}; use another name for custom servers.`);
    }
    if (name === "posthog" && url?.href !== POSTHOG_MCP_URL) {
      throw new Error(`MCP server "posthog" is reserved for ${POSTHOG_MCP_URL}; use another name for custom servers.`);
    }
    const namespace = mcpNamespace(name);
    const ambiguousWith = namespaces.get(namespace);
    if (ambiguousWith) {
      throw new Error(
        `MCP server names "${ambiguousWith}" and "${name}" share a tool namespace; rename one server.`,
      );
    }
    namespaces.set(namespace, name);
    servers.set(name, result);
  }
  return servers;
}


function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1";
}
