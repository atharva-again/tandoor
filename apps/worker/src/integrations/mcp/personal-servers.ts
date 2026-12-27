import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "@tandoor/shared/validation";

/** One user's servers, in the same `mcpServers` shape as the operator configuration. */
const PERSONAL_MCP_SERVERS_FILE = "mcp-servers.json";

export async function readPersonalMcpServers(dataDir: string): Promise<Map<string, unknown>> {
  const path = join(dataDir, PERSONAL_MCP_SERVERS_FILE);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Map();
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && isRecord(parsed.mcpServers)) return new Map(Object.entries(parsed.mcpServers));
  } catch {
    // JSON parse errors may quote saved credentials, so the error itself is not logged.
  }
  // Keep the worker usable, and keep the file so the next save does not overwrite it.
  const invalidPath = `${path}.${randomUUID()}.invalid`;
  await rename(path, invalidPath);
  console.warn(`Saved personal MCP servers are invalid; moved them to ${invalidPath}.`);
  return new Map();
}

export async function writePersonalMcpServers(dataDir: string, servers: ReadonlyMap<string, unknown>): Promise<void> {
  const path = join(dataDir, PERSONAL_MCP_SERVERS_FILE);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ mcpServers: Object.fromEntries(servers) }, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}
