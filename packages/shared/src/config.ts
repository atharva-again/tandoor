import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { accessSync, constants, statSync } from "node:fs";
import { parseMcpServerConfigs } from "./mcp-config.js";

export const DEFAULT_GOOGLE_OAUTH_REDIRECT_URI =
  "https://auth.atharvaverma.com/oauth/google/callback";
export const GOOGLE_OAUTH_CALLBACK_PATH = "/oauth/google/callback";
export const GOOGLE_OAUTH_COMPLETE_PATH = "/oauth/google/complete";
export const MCP_OAUTH_CALLBACK_PATH = "/oauth/mcp/callback";
export const MCP_OAUTH_COMPLETE_PATH = "/oauth/mcp/complete";
export const MCP_OAUTH_OPEN_PATH = "/oauth/mcp/open";
export const FIXED_MODEL_PROVIDER = "openai-codex" as const;
export const FIXED_MODEL_ID = "gpt-6-luna" as const;
export const FIXED_THINKING_LEVEL = "high" as const;

export interface TandoorConfig {
  telegramBotToken: string;
  telegramNativeStop: boolean;
  allowedUserIds: ReadonlySet<string>;
  dataDir: string;
  workerImage: string;
  workerContainerPrefix: string;
  podman: string;
  modelProvider: typeof FIXED_MODEL_PROVIDER;
  modelId: typeof FIXED_MODEL_ID;
  contextDevApiKey?: string;
  browser?: { apiKey: string; origin: string };
  sarvamTtsKeyFile?: string;
  mcpServersJson?: string;
  mcpOAuthEnabled: boolean;
  mcpOAuthRedirectUri: string;
  /** Existing default/desktop Gog client, retained for previously connected accounts. */
  googleOAuthClientFile?: string;
  /** Web OAuth client used only for the public Google callback flow. */
  googleOAuthWebClientFile?: string;
  googleOAuthRedirectUri: string;
  googleOAuthCallbackPort: number;
}

export function validateGoogleOAuthRedirectUri(value: string): string {
  const redirectUri = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    throw new Error("TANDOOR_GOOGLE_OAUTH_REDIRECT_URI must be a valid HTTPS URL.");
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== GOOGLE_OAUTH_CALLBACK_PATH ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      `TANDOOR_GOOGLE_OAUTH_REDIRECT_URI must be an HTTPS URL ending in ${GOOGLE_OAUTH_CALLBACK_PATH}, without query or fragment.`,
    );
  }
  return parsed.toString().replace(/\/$/, "");
}

export function validateMcpOAuthRedirectUri(value: string): string {
  const redirectUri = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    throw new Error("TANDOOR_MCP_OAUTH_REDIRECT_URI must be a valid HTTPS URL.");
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== MCP_OAUTH_CALLBACK_PATH ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      `TANDOOR_MCP_OAUTH_REDIRECT_URI must be an HTTPS URL ending in ${MCP_OAUTH_CALLBACK_PATH}, without query or fragment.`,
    );
  }
  return parsed.toString().replace(/\/$/, "");
}

function csvSet(value: string | undefined): ReadonlySet<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean),
  );
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): TandoorConfig {
  const telegramBotToken = env.TANDOOR_TELEGRAM_BOT_TOKEN?.trim() ?? "";
  const allowedUserIds = csvSet(env.TANDOOR_ALLOWED_USER_IDS);
  const errors: string[] = [];
  const contextDevApiKey = env.TANDOOR_CONTEXT_DEV_API_KEY?.trim();
  const kernelApiKey = env.TANDOOR_KERNEL_API_KEY?.trim();
  const browserOrigin = env.TANDOOR_BROWSER_ORIGIN?.trim();
  const sarvamTtsKeyFile = env.TANDOOR_SARVAM_API_KEY_FILE?.trim();
  const mcpServersJson = env.TANDOOR_MCP_SERVERS_JSON?.trim();
  const googleOAuthClientFile = env.TANDOOR_GOOGLE_OAUTH_CLIENT_FILE?.trim();
  const googleOAuthWebClientFile = env.TANDOOR_GOOGLE_OAUTH_WEB_CLIENT_FILE?.trim();
  const googleOAuthRedirectUri = env.TANDOOR_GOOGLE_OAUTH_REDIRECT_URI?.trim() ||
    DEFAULT_GOOGLE_OAUTH_REDIRECT_URI;
  const defaultMcpOAuthRedirectUri = new URL(DEFAULT_GOOGLE_OAUTH_REDIRECT_URI);
  try {
    const googleRedirect = new URL(googleOAuthRedirectUri);
    defaultMcpOAuthRedirectUri.host = googleRedirect.host;
  } catch {
    // The Google redirect validation below reports malformed configuration together with other errors.
  }
  defaultMcpOAuthRedirectUri.pathname = MCP_OAUTH_CALLBACK_PATH;
  defaultMcpOAuthRedirectUri.search = "";
  defaultMcpOAuthRedirectUri.hash = "";
  const mcpOAuthRedirectUri = env.TANDOOR_MCP_OAUTH_REDIRECT_URI?.trim() ||
    defaultMcpOAuthRedirectUri.toString();
  const googleOAuthCallbackPort = Number(env.TANDOOR_GOOGLE_OAUTH_CALLBACK_PORT ?? "8787");
  const workerContainerPrefix = env.TANDOOR_WORKER_CONTAINER_PREFIX?.trim() || "tandoor";

  if (!telegramBotToken) errors.push("TANDOOR_TELEGRAM_BOT_TOKEN is required.");
  if (allowedUserIds.size === 0) errors.push("Configure TANDOOR_ALLOWED_USER_IDS.");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,40}$/.test(workerContainerPrefix)) {
    errors.push("TANDOOR_WORKER_CONTAINER_PREFIX must be 1-41 letters, numbers, dots, underscores, or hyphens, starting with a letter or number.");
  }
  if (contextDevApiKey && /[\r\n\0]/.test(contextDevApiKey)) {
    errors.push("TANDOOR_CONTEXT_DEV_API_KEY must be a single-line API key.");
  }
  const browserUrl = browserOrigin ? URL.parse(browserOrigin) : null;
  if ((kernelApiKey || browserOrigin) && (!kernelApiKey || /[\r\n\0]/.test(kernelApiKey) ||
    !browserUrl || browserUrl.protocol !== "https:" || browserUrl.username || browserUrl.password ||
    browserUrl.pathname !== "/" || browserUrl.search || browserUrl.hash)) {
    errors.push("Configure TANDOOR_KERNEL_API_KEY and an HTTPS TANDOOR_BROWSER_ORIGIN without a path.");
  }
  let mcpOAuthEnabled = false;
  try {
    mcpOAuthEnabled = [...parseMcpServerConfigs(mcpServersJson).values()].some(
      (server) => server.kind === "http",
    );
  } catch (error) {
    errors.push(error instanceof Error ? error.message : "TANDOOR_MCP_SERVERS_JSON is invalid.");
  }
  if (googleOAuthClientFile) {
    const clientFile = resolve(googleOAuthClientFile);
    try {
      if (!statSync(clientFile).isFile()) throw new Error("not a regular file");
      accessSync(clientFile, constants.R_OK);
    } catch {
      errors.push("TANDOOR_GOOGLE_OAUTH_CLIENT_FILE must point to a readable Google OAuth client JSON file.");
    }
  }
  if (googleOAuthWebClientFile) {
    const clientFile = resolve(googleOAuthWebClientFile);
    try {
      if (!statSync(clientFile).isFile()) throw new Error("not a regular file");
      accessSync(clientFile, constants.R_OK);
    } catch {
      errors.push("TANDOOR_GOOGLE_OAUTH_WEB_CLIENT_FILE must point to a readable Google Web application OAuth client JSON file.");
    }
  }
  try {
    validateGoogleOAuthRedirectUri(googleOAuthRedirectUri);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : "The Google OAuth redirect URI is invalid.");
  }
  try {
    validateMcpOAuthRedirectUri(mcpOAuthRedirectUri);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : "The MCP OAuth redirect URI is invalid.");
  }
  if (
    !Number.isInteger(googleOAuthCallbackPort) ||
    googleOAuthCallbackPort < 1 ||
    googleOAuthCallbackPort > 65535
  ) {
    errors.push("TANDOOR_GOOGLE_OAUTH_CALLBACK_PORT must be an integer between 1 and 65535.");
  }

  if (errors.length > 0) {
    throw new Error(errors.join(" "));
  }

  return {
    telegramBotToken,
    telegramNativeStop: env.TANDOOR_TELEGRAM_NATIVE_STOP?.trim() === "1",
    allowedUserIds,
    dataDir: resolve(env.TANDOOR_DATA_DIR ?? join(homedir(), ".local", "share", "tandoor")),
    workerImage: env.TANDOOR_WORKER_IMAGE?.trim() || "localhost/tandoor-worker:dev",
    workerContainerPrefix,
    podman: env.TANDOOR_PODMAN?.trim() || "podman",
    modelProvider: FIXED_MODEL_PROVIDER,
    modelId: FIXED_MODEL_ID,
    ...(contextDevApiKey ? { contextDevApiKey } : {}),
    ...(kernelApiKey && browserUrl ? { browser: { apiKey: kernelApiKey, origin: browserUrl.origin } } : {}),
    ...(sarvamTtsKeyFile ? { sarvamTtsKeyFile: resolve(sarvamTtsKeyFile) } : {}),
    ...(mcpServersJson ? { mcpServersJson } : {}),
    mcpOAuthEnabled,
    mcpOAuthRedirectUri: validateMcpOAuthRedirectUri(mcpOAuthRedirectUri),
    ...(googleOAuthClientFile
      ? { googleOAuthClientFile: resolve(googleOAuthClientFile) }
      : {}),
    ...(googleOAuthWebClientFile
      ? { googleOAuthWebClientFile: resolve(googleOAuthWebClientFile) }
      : {}),
    googleOAuthRedirectUri: validateGoogleOAuthRedirectUri(googleOAuthRedirectUri),
    googleOAuthCallbackPort,
  };
}
