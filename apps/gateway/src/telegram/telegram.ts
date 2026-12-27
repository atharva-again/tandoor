import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AbortController as AbortControllerPolyfill } from "abort-controller";
import { BotError, GrammyError } from "grammy";
import type { Update } from "grammy/types";
import { defineExtension } from "@earendil-works/pi-durable";
import type { TandoorConfig } from "@tandoor/shared/config";
import { GITHUB_MCP_TOKEN_OPERATION, GITHUB_MCP_TOKEN_SERVICE } from "@tandoor/shared/github-mcp";
import type { WorkerClient } from "@tandoor/protocol";
import {
  INTEGRATION_CONNECT_OPERATION, INTEGRATION_CONNECT_SERVICE, INTEGRATION_FORGET_OPERATION, INTEGRATION_SIGN_OUT_OPERATION,
} from "@tandoor/shared/integration-connect";
import { SIGN_IN_RETRY_OPERATION } from "@tandoor/shared/sign-in-retry";
import { SCHEDULING_SERVICE } from "@tandoor/shared/scheduling-contract";
import { WEB_SERVICE } from "@tandoor/shared/web-contract";
import { BROWSER_SERVICE } from "@tandoor/shared/browser-contract";
import type { WorkerScope } from "@tandoor/shared/scope";
import { BrowserApp } from "../browser/browser-app.js";
import { BrowserService } from "../browser/browser-service.js";
import { ContextWebService } from "../integrations/context-web.js";
import { GatewayWorkStore } from "../gateway-work-store.js";
import { GitHubMcpAuth } from "../auth/github-mcp-auth.js";
import { createTelegramDeliveryTask } from "./delivery-task.js";
import { ScheduleService } from "../scheduling/schedule-service.js";
import { callbackIdentity, hearMessageOptions } from "./base.js";
import { TELEGRAM_COMMANDS, TelegramCommands } from "./commands.js";
import { TelegramDelivery } from "./delivery.js";
import { TelegramGoogleAuth } from "./google-auth.js";
import { registerHearMessage } from "./hear-message.js";
import { TelegramMcpAuth } from "./mcp-auth.js";
import { type GoogleOAuthSession, OAuthCallbackServer } from "../auth/oauth-callback-server.js";
import { TelegramLoginCoordinator } from "./login-coordinator.js";
import { TelegramSignInRecovery } from "./sign-in-recovery.js";
import { TelegramSignInRetry } from "./sign-in-retry.js";
import { TelegramMessageHandler } from "./message-handler.js";
import { TelegramReceiptWriteFailed } from "./receipt.js";
import { createTelegramReplyTask, createTelegramStopTask, registerTelegramGenerationStop } from "./replies.js";
import { replyChoiceCallback } from "./reply-choices.js";
import { createTelegramAdmissionTask, createTelegramTranscriptionTask, TelegramInbox } from "./inbox.js";
import { createScheduledWorkTask } from "../scheduling/scheduled-work-task.js";
import { TelegramScheduledWorkAdapter } from "./scheduled-work-adapter.js";
import { TelegramSchedulingIntegration } from "./scheduling-integration.js";
import { disableTelegramTopics } from "./settings.js";
import { TelegramUI } from "./ui.js";
import { createVoiceTranscriber } from "../voice/voice-transcriber.js";
import { createVoiceSynthesizer } from "../voice/voice-synthesizer.js";
import { expireVoiceReplyText } from "./voice-continuation.js";
import { createTelegramReadMoreTask, registerVoiceReadMore } from "./voice-read-more.js";
import { createVoiceReplyTask } from "./voice-reply.js";
import { WorkerIntegrationBridge } from "../workers/worker-integration-bridge.js";
import type { PodmanWorkerManager } from "../workers/worker-manager.js";
import type { ConnectWorker } from "../workers/worker-client.js";

/** Composition and lifecycle only: features communicate through explicit dependencies, not this object. */
export class TelegramGateway {
  private polling: { controller: AbortControllerPolyfill; done: Promise<void> } | undefined;
  private stopping = false;

  private constructor(
    private readonly ui: TelegramUI,
    private readonly workers: PodmanWorkerManager,
    private readonly bridge: WorkerIntegrationBridge,
    private readonly prepareWorker: (scope: WorkerScope, worker: WorkerClient) => Promise<void>,
    private readonly google: TelegramGoogleAuth,
    private readonly mcpAuth: TelegramMcpAuth,
    private readonly oauthCallback: OAuthCallbackServer<GoogleOAuthSession>,
    private readonly messages: TelegramMessageHandler,
    private readonly schedules: ScheduleService,
    private readonly store: GatewayWorkStore,
    private readonly browser: BrowserService | undefined,
  ) {}

  static async open(config: TandoorConfig, workers: PodmanWorkerManager): Promise<TelegramGateway> {
    const ui = new TelegramUI(config.telegramBotToken, config.allowedUserIds);
    const bridge = new WorkerIntegrationBridge();
    const github = new GitHubMcpAuth(config);
    const prepareWorker = (scope: WorkerScope, worker: WorkerClient): Promise<void> => {
      bridge.watchWorker(scope, worker);
      return github.initializeWorker(worker);
    };
    const connectWorker: ConnectWorker = async (scope) => {
      const worker = await workers.get(scope);
      await prepareWorker(scope, worker);
      return worker;
    };
    const logins = new TelegramLoginCoordinator();
    const recovery = new TelegramSignInRecovery(ui);
    const mcpAuth = new TelegramMcpAuth(ui, config, connectWorker, github, recovery);
    const google = new TelegramGoogleAuth(ui, config, connectWorker, logins, recovery);
    const browser = await BrowserService.open(config, ui);
    const oauthCallback = new OAuthCallbackServer({
      config,
      ...(browser ? { browserApp: new BrowserApp(browser, config.telegramBotToken) } : {}),
      google: google.callbackHandlers(),
      mcp: {
        completeLogin: (url) => mcpAuth.completeCallback(url),
        getAuthorizationUrl: (state) => mcpAuth.authorizationUrl(state),
        getServerName: (state) => mcpAuth.serverNameForState(state),
      },
    });
    const synthesizer = config.sarvamTtsKeyFile
      ? createVoiceSynthesizer((scope) => workers.getVoiceConnection("tts", scope))
      : undefined;
    const playback = synthesizer ? hearMessageOptions : undefined;
    const delivery = new TelegramDelivery(ui, playback);
    const deliveryTask = createTelegramDeliveryTask(delivery, await legacyDeliveryIds(config.dataDir));
    const readMoreTask = createTelegramReadMoreTask(ui, playback);
    // Always register the task definition so existing checkpoints can finish.
    const voiceReplyTask = createVoiceReplyTask(ui, synthesizer, deliveryTask);
    const newVoiceReplies = synthesizer ? voiceReplyTask : undefined;
    const scheduleAdapter = new TelegramScheduledWorkAdapter({
      connectWorker,
      ...(browser ? { browser } : {}),
      isAllowed: (identity) => ui.isAllowed(identity),
      ensurePrivateChat: async (actorId) => {
        try { await ui.bot.api.sendChatAction(Number(actorId), "typing"); }
        catch { throw new Error("Open Tandoor's private chat and tap Start before creating a reminder."); }
      },
    });
    const scheduleTask = createScheduledWorkTask(scheduleAdapter, deliveryTask);
    const web = new ContextWebService(config.contextDevApiKey);
    const stopTask = createTelegramStopTask(ui, connectWorker, browser);
    const replyTask = createTelegramReplyTask(ui, connectWorker, deliveryTask, stopTask, newVoiceReplies, browser);
    const transcriptionTask = createTelegramTranscriptionTask(
      ui, createVoiceTranscriber((scope) => workers.getVoiceConnection("stt", scope)),
    );
    const admissionTask = createTelegramAdmissionTask(ui, connectWorker, replyTask, deliveryTask, transcriptionTask);
    const store = await GatewayWorkStore.open(config.dataDir, [defineExtension({
      name: "tandoor-gateway-work",
      tasks: [scheduleTask, admissionTask, transcriptionTask, replyTask, stopTask, voiceReplyTask, readMoreTask, expireVoiceReplyText, deliveryTask],
    })]).catch(async (error: unknown) => {
      await browser?.stop().catch(() => undefined);
      throw error;
    });
    try {
      const signInRetry = new TelegramSignInRetry(ui, store, recovery, browser);
      registerTelegramGenerationStop(ui, store);
      registerVoiceReadMore(ui, store, readMoreTask);
      registerHearMessage(ui, store, newVoiceReplies);
      const schedules = new ScheduleService(store, scheduleTask, scheduleAdapter);
      const scheduling = new TelegramSchedulingIntegration({ service: schedules, prepareTarget: (target) => scheduleAdapter.prepare(target) });
      bridge.start({
        [GITHUB_MCP_TOKEN_SERVICE]: {
          conversation: "none",
          operations: {
            [GITHUB_MCP_TOKEN_OPERATION]: (scope, request) => github.tokenForWorker(scope, request.payload),
          },
        },
        [INTEGRATION_CONNECT_SERVICE]: {
          conversation: "telegram",
          operations: {
            [INTEGRATION_CONNECT_OPERATION]: (scope, request, signal) =>
              mcpAuth.connectForWorker(scope, request, signal, (owner, task) => signInRetry.recordPrompt(owner, task)),
            [INTEGRATION_FORGET_OPERATION]: (scope, request) => mcpAuth.forgetForWorker(scope, request),
            [INTEGRATION_SIGN_OUT_OPERATION]: (scope, request) => mcpAuth.signOutForWorker(scope, request),
            [SIGN_IN_RETRY_OPERATION]: (scope, request, signal) => signInRetry.execute(scope, request, signal),
          },
        },
        [SCHEDULING_SERVICE]: { conversation: "telegram", operations: scheduling.operations(config.allowedUserIds) },
        [WEB_SERVICE]: { conversation: "telegram", operations: web.operations },
        ...(browser ? { [BROWSER_SERVICE]: { conversation: "telegram", operations: browser.handlers } } : {}),
      });
      const inbox = new TelegramInbox(store, admissionTask, transcriptionTask);
      const commands = new TelegramCommands({
        ui, connectWorker, google, scheduling,
        googleLoginEnabled: Boolean(config.googleOAuthWebClientFile),
        ...(browser ? { browser } : {}),
        ...(playback ? { playback } : {}),
      });
      const messages = new TelegramMessageHandler({
        ui, token: config.telegramBotToken, google, commands, inbox,
      });
      return new TelegramGateway(ui, workers, bridge, prepareWorker, google, mcpAuth, oauthCallback, messages, schedules, store, browser);
    } catch (error) {
      bridge.stop();
      await browser?.stop().catch(() => undefined);
      await store.close().catch(() => undefined);
      throw error;
    }
  }

  async start(): Promise<void> {
    await this.workers.startVoiceServices();
    await this.ui.bot.init();
    this.mcpAuth.start((owner, id, text) => this.messages.handleIntegrationConnected(owner, id, text));
    await this.oauthCallback.start();
    this.ui.bot.on("message", (ctx) => this.messages.handleMessageUpdate(ctx));
    this.ui.bot.callbackQuery(replyChoiceCallback, (ctx) => this.messages.handleReplyChoice(ctx));
    this.ui.bot.callbackQuery(/^br:retry:([a-f0-9]{32})$/, async (ctx) => {
      const callback = callbackIdentity(ctx);
      if (!callback || !this.ui.isAllowed(callback.identity) || !this.browser) {
        await ctx.answerCallbackQuery({ text: "This sign-in button is no longer active." });
        return;
      }
      const text = await this.browser.retrySignIn(String(callback.identity.senderId), ctx.match[1]!, callback.messageId)
        .catch(() => "Check the latest sign-in message in this chat.");
      await ctx.answerCallbackQuery(text ? { text } : {});
    });
    this.ui.bot.on("callback_query:data", (ctx) => this.ui.handleCallback(ctx));
    await disableTelegramTopics(this.ui.bot)
      .catch((error: unknown) => console.warn("Could not disable Telegram topics:", error instanceof Error ? error.message : error));
    await this.ui.bot.api.setMyCommands(TELEGRAM_COMMANDS);
    await this.schedules.initialize();
    this.store.start();
    this.browser?.start((owner, id, text) => this.messages.handleBrowserHandoff(owner, id, text));
    await this.ui.bot.api.deleteWebhook();
    if (this.stopping) return;
    console.log(`Tandoor is listening as @${this.ui.bot.botInfo.username}.`);
    const controller = new AbortControllerPolyfill();
    const polling = { controller, done: this.pollUpdates(controller) };
    this.polling = polling;
    void this.workers.startKnownWorkers(this.prepareWorker).catch((error: unknown) =>
      console.warn("Could not enumerate existing workers:", error));
    try {
      await polling.done;
    } finally {
      if (this.polling === polling) {
        this.polling = undefined;
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const polling = this.polling;
    polling?.controller.abort();
    await polling?.done.catch(() => undefined);
    this.bridge.stop();
    this.mcpAuth.stop();
    const browserStopped = await Promise.allSettled([this.browser?.stop()]);
    const results = await Promise.allSettled([
      this.store.close(),
      this.google.stop(),
      this.oauthCallback.stop(),
    ]);
    const failures = [...browserStopped, ...results].flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "Gateway shutdown did not finish cleanly.");
  }

  /** Acknowledge updates only on the next poll, after their handlers have finished successfully. */
  private async pollUpdates(controller: AbortControllerPolyfill): Promise<void> {
    let offset: number | undefined;
    const allowedUpdates = ["message", "callback_query", "stopped_message_generation"] as const;

    while (!controller.signal.aborted) {
      let updates: Update[];
      try {
        updates = await this.ui.bot.api.getUpdates(
          { ...(offset === undefined ? {} : { offset }), timeout: 30, allowed_updates: allowedUpdates },
          controller.signal,
        );
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof GrammyError && [401, 409].includes(error.error_code)) throw error;
        const retryAfter = error instanceof GrammyError ? error.parameters.retry_after : undefined;
        const delayMs = typeof retryAfter === "number" ? retryAfter * 1_000 : 3_000;
        console.warn("Telegram polling failed:", error instanceof Error ? error.message : error);
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            controller.signal.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, delayMs);
          controller.signal.addEventListener("abort", finish, { once: true });
          if (controller.signal.aborted) finish();
        });
        continue;
      }

      for (const update of updates) {
        if (controller.signal.aborted) return;
        try {
          await this.ui.bot.handleUpdate(update);
        } catch (error) {
          if (!(error instanceof BotError)) throw error;
          console.error("Telegram update failed:", error.message);
          if (error.error instanceof TelegramReceiptWriteFailed) {
            // Only the gateway store can block acknowledgement. Keep this offset
            // and retry instead of exiting or discarding the unconfirmed update.
            await delay(3_000);
            break;
          }
        }
        offset = update.update_id + 1;
      }
    }
  }
}

async function legacyDeliveryIds(dataDir: string): Promise<ReadonlySet<string>> {
  let value: unknown;
  try { value = JSON.parse(await readFile(join(dataDir, "gateway", "scheduled-deliveries.json"), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
  if (!Array.isArray(value) || !value.every((id: unknown) => typeof id === "string")) {
    throw new Error("The legacy Telegram delivery receipt store is invalid.");
  }
  return new Set(value);
}
