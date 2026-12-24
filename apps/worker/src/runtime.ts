import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createRegistry, defineExtension, Harness } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { ConversationAction } from "@tandoor/protocol";
import { FileCredentialStore } from "./auth/credential-store.js";
import type { WorkerConfig } from "./config.js";
import { Conversations } from "./conversation/conversations.js";
import { HistoryIndexer } from "./conversation/history/indexer.js";
import { historyTools } from "./conversation/history/tools.js";
import { controlConversation as runConversationControl } from "./conversation/control.js";
import { AdvanceInboxAfterStop } from "./conversation/inbox-after-stop.js";
import { WorkerMessages } from "./conversation/messages.js";
import { createResponseSnapshotExtension } from "./conversation/response-snapshot.js";
import { TimeContext } from "./conversation/time-context.js";
import { createBrowserTools } from "./integrations/browser/tools.js";
import { createConnectTool } from "./integrations/connect-tool.js";
import { GogAgentGuidance } from "./integrations/google/gog.js";
import { GoogleAccounts } from "./integrations/google/google-accounts.js";
import { IntegrationRequestBroker } from "./integrations/integration-broker.js";
import { GatewayIntegrationClient } from "./integrations/integration-client.js";
import { createGitHubTokenProvider } from "./integrations/mcp/github-mcp-token.js";
import { McpRuntime } from "./integrations/mcp/mcp.js";
import { MetakipAgentGuidance } from "./integrations/mcp/metakip-guidance.js";
import { createWebTools } from "./integrations/web.js";
import { createCodexImageTool } from "./media/codex-image.js";
import { createSchedulingExtension } from "./scheduling.js";

export class DurableWorkerRuntime {
  readonly messages: WorkerMessages;
  readonly google: GoogleAccounts;
  private readonly conversations: Conversations;

  private constructor(
    private readonly harness: Harness,
    config: WorkerConfig,
    private readonly models: ReturnType<typeof createModels>,
    private readonly workspace: string,
    readonly integrations: Pick<IntegrationRequestBroker, "subscribe" | "resolve">,
    private readonly codemodeSandbox: CodemodeSandbox,
    readonly mcp: McpRuntime,
    private readonly history: HistoryIndexer,
  ) {
    this.google = new GoogleAccounts(config, workspace);
    this.conversations = new Conversations(harness, config, workspace);
    this.messages = new WorkerMessages(harness, (key) => this.conversations.get(key), workspace);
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
    const history = new HistoryIndexer(join(config.dataDir, "search.sqlite"));
    const codemodeSandbox = new CodemodeSandbox();
    let mcpRuntime: McpRuntime | undefined;
    try {
      mcpRuntime = await McpRuntime.install(config, registry, workspaceRoot, createGitHubTokenProvider(config.scope, integrationBroker));
      registry.install(CodingTools);
      registry.install(createCodemodeExtension({ sandbox: codemodeSandbox }));
      registry.install(historyTools(history));
      registry.install(GogAgentGuidance);
      registry.install(MetakipAgentGuidance);
      registry.install(createConnectTool(integrationClient));
      registry.install(defineExtension({ name: "tandoor-messages", tasks: [AdvanceInboxAfterStop] }));
      registry.install(createResponseSnapshotExtension(workspaceRoot));
      registry.install(TimeContext);
      registry.install(createSchedulingExtension(integrationClient));
      if (config.contextWebEnabled) registry.install(createWebTools(integrationClient));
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
      history.start(harness);
      harness.resume();
      return new DurableWorkerRuntime(
        harness,
        config,
        models,
        workspaceRoot,
        integrationBroker,
        codemodeSandbox,
        mcpRuntime,
        history,
      );
    } catch (error) {
      await Promise.all([mcpRuntime?.close(), codemodeSandbox.close(), history.close()]);
      throw error;
    }
  }

  async controlConversation(
    key: string,
    action: ConversationAction,
    instructions: string,
  ): Promise<string> {
    const conversation = await this.conversations.get(key);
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
        this.history.close(),
        this.mcp.close(),
        this.codemodeSandbox.close(),
      ]);
    }
  }
}
