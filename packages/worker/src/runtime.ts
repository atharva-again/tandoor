import { mkdir, readFile, realpath, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { FileCredentialStore } from "./auth/credential-store.js";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
  createRegistry,
  defineExtension,
  defineDocFamily,
  Harness,
  type Conversation,
  type ConversationId,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type {
  ConversationAction,
  GoogleLoginCancelStatus,
} from "../../shared/src/grpc.js";
import { FIXED_THINKING_LEVEL } from "../../shared/src/config.js";
import type { WorkerConfig } from "./config.js";
import { controlConversation as runConversationControl } from "./conversation-control.js";
import { createCodexImageTool } from "./codex-image.js";
import { WorkerMessages } from "./messages.js";
import { AdvanceInboxAfterStop } from "./inbox-after-stop.js";
import { IntegrationRequestBroker } from "./integration-broker.js";
import { GatewayIntegrationClient } from "./integration-client.js";
import { createGitHubTokenProvider } from "./github-mcp-token.js";
import {
  completeGoogleOAuthLogin,
  disconnectGoogleAccount,
  GogAgentGuidance,
  listGoogleAccounts,
  startGoogleOAuthLogin,
  validateGoogleEmail,
  type GogExecutionOptions,
} from "./gog.js";
import { createSchedulingExtension } from "./scheduling.js";
import { createWebTools } from "./web.js";
import { createBrowserTools } from "./browser-tools.js";
import { createResponseSnapshotExtension } from "./response-snapshot.js";
import { TimeContext } from "./time-context.js";
import { McpRuntime } from "./mcp.js";
import { MetakipAgentGuidance } from "./metakip-guidance.js";
import { createConnectTool } from "./connect-tool.js";
import type { McpLoginIntent } from "../../shared/src/integration-connect.js";

const TELEGRAM_AGENT_INSTRUCTIONS = [
  "Tandoor Telegram delivery rules:",
  "When the user asks you to send a file or image from this conversation's workspace to Telegram, include MEDIA:<path> in your final response for each file.",
  "Paths may be relative to the workspace or absolute paths inside it; use quoted paths when they contain spaces.",
  "Only files inside the Tandoor workspace can be attached. Do not claim a file was sent unless you included its MEDIA marker.",
  "The Telegram adapter removes each marker from the visible reply and sends the referenced file.",
].join(" ");
const WRITING_INSTRUCTION = "Do not use em dashes";
const LEGACY_PROACTIVITY_INSTRUCTION = [
  "Answer the user's request completely. Then identify the single next action that would most advance their goal.",
  "When a tap can start a useful next step with no setup question, attach a button for it and a decline.",
  "For that offer, the quick-reply tool is required: give one action that needs no more information and one decline.",
  "For an eligible offer, call offer_reply_choices before writing your final reply; do not offer the same action in text alone.",
  "Use exactly two distinct labels, both at most 24 characters: a short action verb plus its object, and 'Not now'.",
  "For no eligible offer, simply answer.",
  "Before finishing, make this decision explicitly: if there is an obvious worthwhile activity you can start with the user right now, offer it through the tool.",
  "Do not omit an eligible offer just because your main answer is complete.",
  "If there is no such activity or the user opted out, stop.",
].join(" ");
const LEGACY_SINGLE_FOLLOW_UP_INSTRUCTION = [
  "Answer the user's request completely. Offer a follow-up only if it would clearly help the user.",
  "If a single tap can start that follow-up without a setup question, use offer_reply_choices with one short action label.",
  "Do not add a decline button such as 'Not now'; the user can ignore the offer.",
  "If there is no clearly useful follow-up or the user opted out, simply answer.",
].join(" ");
const PROACTIVITY_INSTRUCTION = [
  "Answer the user's request completely. Offer a follow-up only if it would clearly help the user.",
  "If a single tap can start that follow-up without a setup question, include a reply button with one short action label in your attach_buttons call.",
  "When attaching both links and replies, include all buttons in one call. Do not add a decline button such as 'Not now'.",
  "If there is no clearly useful follow-up or the user opted out, do not add a follow-up button.",
].join(" ");

interface ConversationIndex {
  conversations: Record<string, number>;
}

const ConversationIndexDoc = defineDocFamily<{ conversationId: number | null }, null>({
  kind: "tandoor.telegram-conversation-index",
  version: 1,
  family: true,
  scope: "session",
  initial: () => ({ conversationId: null }),
  checkpointWhen: () => false,
});

interface GoogleLoginSession {
  email: string;
  expiresAt: number;
  status: "awaiting_callback" | "completing" | "completed";
  completion?: Promise<void>;
}

export class DurableWorkerRuntime {
  readonly messages: WorkerMessages;
  private readonly conversations = new Map<string, Conversation>();
  private readonly opening = new Map<string, Promise<Conversation>>();
  private readonly googleLoginSessions = new Map<string, GoogleLoginSession>();
  private googleLoginStarting = false;
  private indexQueue: Promise<void> = Promise.resolve();
  private readonly codemodeSandbox: CodemodeSandbox;
  private readonly mcpRuntime: McpRuntime;

  private constructor(
    private readonly harness: Harness,
    private readonly config: WorkerConfig,
    private readonly models: ReturnType<typeof createModels>,
    private readonly workspace: string,
    readonly integrationBroker: IntegrationRequestBroker,
    codemodeSandbox: CodemodeSandbox,
    mcpRuntime: McpRuntime,
  ) {
    this.codemodeSandbox = codemodeSandbox;
    this.mcpRuntime = mcpRuntime;
    this.messages = new WorkerMessages(harness, (key) => this.getConversation(key), workspace);
  }

  static async open(config: WorkerConfig): Promise<DurableWorkerRuntime> {
    const workspace = join(config.dataDir, "workspace");
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    const workspaceRoot = await realpath(workspace);
    const credentials = new FileCredentialStore(join(config.dataDir, "shared-auth", "credentials.json"));
    const models = createModels({ credentials });
    const openaiCodex = openaiCodexProvider();
    models.setProvider({ ...openaiCodex, auth: { oauth: openaiCodex.auth.oauth! } });
    const defaultModel = models.getModel(config.modelProvider, config.modelId);
    if (!defaultModel || defaultModel.type !== "chat") {
      throw new Error(`Unknown model "${config.modelId}" for provider "${config.modelProvider}".`);
    }
    const integrationBroker = new IntegrationRequestBroker();
    const integrationClient = new GatewayIntegrationClient(config.scope, integrationBroker);
    const registry = createRegistry();
    const codemodeSandbox = new CodemodeSandbox();
    let mcpRuntime: McpRuntime | undefined;
    try {
      mcpRuntime = await McpRuntime.install(config, registry, workspaceRoot, createGitHubTokenProvider(config.scope, integrationBroker));
      registry.install(CodingTools);
      registry.install(createCodemodeExtension({ sandbox: codemodeSandbox }));
      registry.install(GogAgentGuidance);
      registry.install(MetakipAgentGuidance);
      registry.install(createConnectTool(integrationClient));
      registry.install(defineExtension({ name: "tandoor-messages", tasks: [AdvanceInboxAfterStop] }));
      registry.install(createResponseSnapshotExtension(workspaceRoot));
      registry.install(TimeContext);
      const scheduling = createSchedulingExtension({
        integrationClient,
      });
      registry.install(scheduling);
      if (config.contextWebEnabled) {
        registry.install(createWebTools({ integrationClient }));
      }
      if (config.browserEnabled) registry.install(createBrowserTools(integrationClient, workspaceRoot));
      registry.install(
        defineExtension({
          name: "tandoor-codex-image",
          tools: [createCodexImageTool({ workspace: workspaceRoot })],
        }),
      );
      const storage = await openNodeSqliteStorage(join(config.dataDir, "conversations.sqlite"));
      const harness = await Harness.open(
        storage,
        {
          models,
          registry,
          settings: { followUpMode: "one-at-a-time", afterFailedRun: "continue" },
          env: (target) =>
            new NodeExecutionEnv({
              cwd: target.cwd ?? workspaceRoot,
              // Do not pass model or gRPC credentials to shell commands. Google credentials and their keyring
              // password are scoped to this worker's own mounted volume.
              shellEnv: {
                PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
                HOME: workspace,
                TMPDIR: "/tmp",
                LANG: process.env.LANG ?? "C.UTF-8",
                GOG_HOME: join(workspaceRoot, ".gogcli"),
                GOG_KEYRING_BACKEND: "file",
                GOG_KEYRING_PASSWORD: config.gogKeyringPassword,
                DBUS_SESSION_BUS_ADDRESS: "disabled:",
              },
            }),
        },
        BACKGROUND_CONTEXT,
      );
      harness.resume();
      return new DurableWorkerRuntime(
        harness,
        config,
        models,
        workspaceRoot,
        integrationBroker,
        codemodeSandbox,
        mcpRuntime,
      );
    } catch (error) {
      await Promise.all([mcpRuntime?.close(), codemodeSandbox.close()]);
      throw error;
    }
  }

  async startGoogleLogin(emailValue: string): Promise<{
    sessionId: string;
    email: string;
    authUrl: string;
  }> {
    this.pruneGoogleLoginSessions();
    if (
      this.googleLoginStarting ||
      [...this.googleLoginSessions.values()].some((session) => session.status !== "completed")
    ) {
      throw new Error("A Google account login is already in progress in this worker.");
    }
    for (const [sessionId, session] of this.googleLoginSessions) {
      if (session.status === "completed") this.googleLoginSessions.delete(sessionId);
    }
    const email = validateGoogleEmail(emailValue);
    this.googleLoginStarting = true;
    try {
      const result = await startGoogleOAuthLogin(email, {
        ...this.gogOptions,
        googleOAuthRedirectUri: this.config.googleOAuthRedirectUri,
        ...(this.config.googleOAuthWebClientFile
          ? { googleOAuthWebClientFile: this.config.googleOAuthWebClientFile }
          : {}),
      });
      const sessionId = randomUUID();
      this.googleLoginSessions.set(sessionId, {
        email,
        // Gog's remote OAuth state expires after ten minutes. Keep a small
        // buffer so Tandoor does not tell a user the session is still valid
        // after Gog has discarded its verifier.
        expiresAt: Date.now() + 9 * 60_000,
        status: "awaiting_callback",
      });
      return { sessionId, email, authUrl: result.authUrl };
    } finally {
      this.googleLoginStarting = false;
    }
  }

  startMcpLogin(serverName: string, intent: McpLoginIntent) {
    return this.mcpRuntime.startLogin(serverName, intent);
  }

  async completeMcpLogin(serverName: string, state: string, code: string, iss?: string): Promise<void> {
    await this.mcpRuntime.completeLogin(serverName, state, code, iss);
  }

  async cancelMcpLogin(serverName: string, state: string): Promise<boolean> {
    return this.mcpRuntime.cancelLogin(serverName, state);
  }

  async logoutMcp(serverName: string): Promise<{ wasConnected: boolean; cancelledLogin: boolean }> {
    return this.mcpRuntime.logout(serverName);
  }

  reloadGitHubMcp(): Promise<void> {
    return this.mcpRuntime.reloadGitHub();
  }

  async completeGoogleLogin(sessionId: string, authUrl: string): Promise<void> {
    this.pruneGoogleLoginSessions();
    const session = this.googleLoginSessions.get(sessionId);
    if (!session) throw new Error("This Google sign in is no longer active. Start again with /login_google.");
    if (session.status === "completed") return;
    if (session.status === "completing") {
      if (!session.completion) throw new Error("Google sign in is already finishing. Wait for its result.");
      await session.completion;
      return;
    }
    if (Date.now() > session.expiresAt) {
      this.googleLoginSessions.delete(sessionId);
      throw new Error("This Google sign in expired. Start again with /login_google.");
    }
    session.status = "completing";
    const completion = completeGoogleOAuthLogin(session.email, authUrl, {
      ...this.gogOptions,
      googleOAuthRedirectUri: this.config.googleOAuthRedirectUri,
    });
    session.completion = completion;
    try {
      await completion;
      session.status = "completed";
    } catch (error) {
      session.status = "awaiting_callback";
      throw error;
    } finally {
      delete session.completion;
    }
  }

  cancelGoogleLogin(sessionId: string): GoogleLoginCancelStatus {
    this.pruneGoogleLoginSessions();
    const session = this.googleLoginSessions.get(sessionId);
    if (!session) return "inactive";
    if (session.status === "completing") return "completing";
    if (session.status === "completed") return "completed";
    this.googleLoginSessions.delete(sessionId);
    return "cancelled";
  }

  private pruneGoogleLoginSessions(): void {
    const now = Date.now();
    for (const [sessionId, session] of this.googleLoginSessions) {
      if (session.status === "awaiting_callback" && now > session.expiresAt) {
        this.googleLoginSessions.delete(sessionId);
      }
    }
  }

  watchIntegrationRequests(emit: (request: import("../../shared/src/grpc.js").IntegrationRequest) => void): () => void {
    return this.integrationBroker.subscribe(emit);
  }

  resolveIntegrationRequest(resolution: import("../../shared/src/grpc.js").IntegrationRequestResolution): boolean {
    return this.integrationBroker.resolve(resolution);
  }

  listGoogleAccounts(): Promise<string[]> {
    return listGoogleAccounts(this.gogOptions);
  }

  disconnectGoogleAccount(email: string): Promise<void> {
    return disconnectGoogleAccount(email, this.gogOptions);
  }

  private get gogOptions(): GogExecutionOptions {
    return { workspace: this.workspace, keyringPassword: this.config.gogKeyringPassword };
  }

  async controlConversation(
    key: string,
    action: ConversationAction,
    instructions: string,
  ): Promise<string> {
    const conversation = await this.getConversation(key);
    return runConversationControl(
      {
        harness: this.harness,
        models: this.models,
        workspace: this.workspace,
      },
      conversation,
      action,
      instructions,
    );
  }

  async close(): Promise<void> {
    try {
      await this.harness.close(BACKGROUND_CONTEXT);
    } finally {
      await Promise.all([
        this.mcpRuntime.close(),
        this.codemodeSandbox.close(),
      ]);
    }
  }

  private async getConversation(key: string): Promise<Conversation> {
    const existing = this.conversations.get(key);
    if (existing) return existing;
    const pending = this.opening.get(key);
    if (pending) return pending;

    const opening = this.openConversation(key);
    this.opening.set(key, opening);
    try {
      const conversation = await opening;
      this.conversations.set(key, conversation);
      return conversation;
    } finally {
      this.opening.delete(key);
    }
  }

  private async openConversation(key: string): Promise<Conversation> {
    const previous = this.indexQueue;
    let release!: () => void;
    this.indexQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await this.openConversationUnderLock(key);
    } finally {
      release();
    }
  }

  private async openConversationUnderLock(key: string): Promise<Conversation> {
    const mapping = await this.harness.snapshot(ConversationIndexDoc, key, BACKGROUND_CONTEXT);
    const legacyIndex = mapping?.conversationId == null
      ? await this.readIndex(join(this.config.dataDir, "conversation-index.json"))
      : undefined;
    const knownId = (mapping?.conversationId ?? legacyIndex?.conversations[key]) as ConversationId | undefined;
    if (knownId !== undefined) {
      const existing = await this.harness.conversation(knownId, BACKGROUND_CONTEXT);
      if (existing) {
        if (mapping?.conversationId == null) {
          await this.harness.commit(async (tx) => {
            (await tx.doc(ConversationIndexDoc, key, null)).conversationId = knownId;
          }, BACKGROUND_CONTEXT);
        }
        const agent = await existing.agent(BACKGROUND_CONTEXT);
        const paragraphs = (agent.instructions ?? "")
          .split("\n\n")
          .filter((instruction) =>
            !instruction.startsWith("Tandoor Codex image generation:") &&
            !instruction.startsWith("Tandoor Google Workspace access:") &&
            !instruction.startsWith("Tandoor proactive follow-ups:") &&
            instruction !== LEGACY_PROACTIVITY_INSTRUCTION &&
            instruction !== LEGACY_SINGLE_FOLLOW_UP_INSTRUCTION &&
            instruction !== "Be proactive"
          );
        const currentInstructions = paragraphs.join("\n\n");
        const instructions = [
          currentInstructions,
          currentInstructions.includes("Tandoor Telegram delivery rules:") ? "" : TELEGRAM_AGENT_INSTRUCTIONS,
          paragraphs.includes(WRITING_INSTRUCTION) ? "" : WRITING_INSTRUCTION,
          paragraphs.includes(PROACTIVITY_INSTRUCTION) ? "" : PROACTIVITY_INSTRUCTION,
        ].filter(Boolean).join("\n\n");
        const modelNeedsUpdate =
          agent.model?.provider !== this.config.modelProvider ||
          agent.model?.modelId !== this.config.modelId;
        if (
          instructions !== agent.instructions ||
          modelNeedsUpdate ||
          agent.thinkingLevel !== FIXED_THINKING_LEVEL
        ) {
          await existing.configure(
            {
              instructions,
              ...(modelNeedsUpdate
                ? { model: { provider: this.config.modelProvider, modelId: this.config.modelId } }
                : {}),
              ...(agent.thinkingLevel !== FIXED_THINKING_LEVEL
                ? { thinkingLevel: FIXED_THINKING_LEVEL }
                : {}),
            },
            BACKGROUND_CONTEXT,
          );
        }
        return existing;
      }
    }

    const conversation = await this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        init: async (tx, conversationId) => {
          (await tx.doc(ConversationIndexDoc, key, null)).conversationId = conversationId;
        },
        agent: {
          model: { provider: this.config.modelProvider, modelId: this.config.modelId },
          thinkingLevel: FIXED_THINKING_LEVEL,
          cwd: this.workspace,
          instructions: [TELEGRAM_AGENT_INSTRUCTIONS, WRITING_INSTRUCTION, PROACTIVITY_INSTRUCTION].join("\n\n"),
        },
      },
      BACKGROUND_CONTEXT,
    );
    return conversation;
  }

  private async readIndex(path: string): Promise<ConversationIndex> {
    try {
      const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "conversations" in parsed &&
        typeof parsed.conversations === "object" &&
        parsed.conversations !== null
      ) {
        return { conversations: parsed.conversations as Record<string, number> };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return { conversations: {} };
  }

}
