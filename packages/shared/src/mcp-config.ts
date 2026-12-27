import { isRecord } from "./validation.js";
import {
  mcpNamespace,
  validateMcpServerConfig,
  type McpServerConfigResult,
} from "@earendil-works/pi-mcp";

export type ValidMcpServerConfig = Extract<McpServerConfigResult, { kind: "stdio" | "http" }>;
export type HttpMcpServerConfig = Extract<ValidMcpServerConfig, { kind: "http" }>;

export function isMcpServerName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

export function mcpServerDisplayName(name: string): string {
  if (name === "github") return "GitHub";
  return name.split(/[-_]+/).filter(Boolean).map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`).join(" ") || name;
}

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

/** Operator configuration is shared by every worker, so it cannot carry one account's credentials. */
export function parseMcpServerConfigs(raw: string | undefined): Map<string, ValidMcpServerConfig> {
  const servers = new Map<string, ValidMcpServerConfig>();
  for (const [name, entry] of Object.entries(readMcpEntries(raw))) {
    const server = parseMcpServer(name, entry);
    if (server.kind === "stdio" && server.config.env !== undefined) {
      throw new Error(`MCP server "${name}": static stdio environment values are not supported.`);
    }
    if (server.kind === "http" && server.config.headers !== undefined) {
      throw new Error(`MCP server "${name}": static HTTP headers are not supported; use OAuth instead.`);
    }
    if (server.config.enabled === false) continue;
    assertMcpNamespaceAvailable(name, servers.keys());
    servers.set(name, server);
  }
  return servers;
}

/** A personal server lives in one user's worker, so it may use that user's own headers and environment. */
export function parsePersonalMcpServer(name: string, entry: unknown): ValidMcpServerConfig {
  // The gateway handles these sign-ins itself.
  if (name === "google" || name === "github") {
    throw new Error(`MCP server name "${name}" is reserved; use another name.`);
  }
  return parseMcpServer(name, entry);
}

export function assertMcpNamespaceAvailable(name: string, configured: Iterable<string>): void {
  for (const other of configured) {
    if (other === name) throw new Error(`MCP server name "${name}" is already in use.`);
    if (mcpNamespace(other) === mcpNamespace(name)) {
      throw new Error(`MCP server names "${other}" and "${name}" share a tool namespace; rename one server.`);
    }
  }
}

function parseMcpServer(name: string, entry: unknown): ValidMcpServerConfig {
  if (!isMcpServerName(name)) {
    throw new Error(`Invalid MCP server name "${name}"; use 1-64 letters, numbers, underscores, or hyphens.`);
  }
  const result = validateMcpServerConfig(name, entry);
  if (result.kind === "invalid") throw new Error(result.error);
  if (result.kind === "http") {
    const url = new URL(result.config.url);
    if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
      throw new Error(
        `MCP server "${name}": remote HTTP servers must use HTTPS; plain HTTP is allowed only on localhost.`,
      );
    }
  } else if (result.config.oauth !== undefined) {
    throw new Error(`MCP server "${name}": OAuth is supported only for Streamable HTTP servers.`);
  }
  return result;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1";
}
