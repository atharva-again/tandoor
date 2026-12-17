import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AbortController as AbortControllerPolyfill } from "abort-controller";
import { BotError, GrammyError } from "grammy";
import type { Update } from "grammy/types";
import { defineExtension } from "@earendil-works/pi-durable";
import type { TandoorConfig } from "../../shared/src/config.js";
import { GITHUB_MCP_TOKEN_SERVICE } from "../../shared/src/github-mcp.js";
import type { WorkerClient } from "../../shared/src/grpc.js";
import { INTEGRATION_CONNECT_SERVICE } from "../../shared/src/integration-connect.js";
import { SIGN_IN_RETRY_OPERATION } from "../../shared/src/sign-in-retry.js";
import { BROWSER_SERVICE, browserEventTask } from "../../shared/src/browser-contract.js";
import { conversationKey, type WorkerScope } from "../../shared/src/scope.js";
import { BrowserApp } from "./browser-app.js";
import { BrowserService } from "./browser-service.js";
import { ContextWebService } from "./context-web.js";
import { GatewayWorkStore } from "./gateway-work-store.js";
import { GitHubMcpAuth } from "./github-mcp-auth.js";
import { createTelegramDeliveryTask } from "./telegram-delivery-task.js";
import { ScheduleService } from "./schedule-service.js";
import { callbackIdentity, hearMessageOptions } from "./telegram-base.js";
import { TELEGRAM_COMMANDS, TelegramCommands } from "./telegram-commands.js";
import { TelegramDelivery } from "./telegram-delivery.js";
import { TelegramGoogleAuth } from "./telegram-google-auth.js";
import { registerHearMessage } from "./telegram-hear-message.js";
import { TelegramMcpAuth } from "./telegram-mcp-auth.js";
import { OAuthCallbackServer } from "./oauth-callback-server.js";
import { TelegramLoginCoordinator } from "./telegram-login-coordinator.js";
import { TelegramSignInRecovery } from "./telegram-sign-in-recovery.js";
import { TelegramSignInRetry } from "./telegram-sign-in-retry.js";
import { TelegramMessageHandler } from "./telegram-message-handler.js";
import { TelegramReceiptWriteFailed } from "./telegram-receipt.js";
import { createTelegramReplyTask, createTelegramStopTask, registerTelegramGenerationStop } from "./telegram-replies.js";
import { replyChoiceCallback } from "./telegram-reply-choices.js";
import { createTelegramAdmissionTask, createTelegramTranscriptionTask, TelegramInbox } from "./telegram-inbox.js";
import { createScheduledWorkTask } from "./scheduled-work-task.js";
import { TelegramScheduledWorkAdapter } from "./telegram-scheduled-work-adapter.js";
import { TelegramSchedulingIntegration } from "./telegram-scheduling-integration.js";
import { disableTelegramTopics } from "./telegram-settings.js";
import { TelegramUI } from "./telegram-ui.js";
import { createVoiceTranscriber } from "./voice-transcriber.js";
import { createVoiceSynthesizer } from "./voice-synthesizer.js";
import { expireVoiceReplyText } from "./telegram-voice-continuation.js";
import { createTelegramReadMoreTask, registerVoiceReadMore } from "./telegram-voice-read-more.js";
import { createVoiceReplyTask } from "./telegram-voice-reply.js";
import { WorkerIntegrationBridge, type ServiceIntegration } from "./worker-integration-bridge.js";
import type { PodmanWorkerManager } from "./worker-manager.js";
import type { ConnectWorker } from "./worker-client.js";

/** Composition and lifecycle only: features communicate through explicit dependencies, not this object. */
export class TelegramGateway {
  private pollingController: AbortControllerPolyfill | undefined;
  private polling: Promise<void> | undefined;
  private stopping = false;

  private constructor(
    private readonly ui: TelegramUI,
    private readonly workers: PodmanWorkerManager,
    private readonly bridge: WorkerIntegrationBridge,
    private readonly prepareWorker: (scope: WorkerScope, worker: WorkerClient) => Promise<void>,
    private readonly google: TelegramGoogleAuth,
    private readonly mcpAuth: TelegramMcpAuth,
    private readonly oauthCallback: OAuthCallbackServer<import("./oauth-callback-server.js").GoogleOAuthSession>,
    private readonly messages: TelegramMessageHandler,
    private readonly schedules: ScheduleService,
    private readonly store: GatewayWorkStore,
    private readonly browser: BrowserService | undefined,
  ) {}

  static async open(config: TandoorConfig, workers: PodmanWorkerManager): Promise<TelegramGateway> {
    const ui = new TelegramUI(config.telegramBotToken, config.allowedUserIds);
    const services = new Map<string, ServiceIntegration>();
    const bridge = new WorkerIntegrationBridge(services);
    const github = new GitHubMcpAuth(config);
    services.set(GITHUB_MCP_TOKEN_SERVICE, (scope, request) => github.tokenForWorker(scope, request.payloadJson));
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
    let inbox: TelegramInbox;
    const browser = await BrowserService.open(config, ui, async (owner, id, text) => {
      const identity = { chatId: Number(owner), senderId: Number(owner), chatType: "private" as const };
      if (!ui.isAllowed(identity)) return;
      await inbox.accept({
        conversationKey: conversationKey(identity), requestId: browserEventTask(owner, id),
        text, attachments: [], senderId: owner, senderName: "Tandoor Browser", chatId: owner,
        channel: "telegram", timestampMs: Date.now(),
      }, identity);
    });
    if (browser) services.set(BROWSER_SERVICE, (scope, request, signal) => browser.execute(scope, request, signal));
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
    services.set("context_web", (_scope, request, signal) => web.execute(request.integrationId, request.operation, request.payloadJson, signal));
    const stopTask = createTelegramStopTask(ui, connectWorker, browser);
    let signInRetry: TelegramSignInRetry;
    const replyTask = createTelegramReplyTask(ui, connectWorker, deliveryTask, stopTask, config.telegramNativeStop,
      (owner, task) => signInRetry.hasPrompt(owner, task), newVoiceReplies, browser);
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
      signInRetry = new TelegramSignInRetry(ui, store, recovery, browser);
      services.set(INTEGRATION_CONNECT_SERVICE, (scope, request, signal) => request.operation === SIGN_IN_RETRY_OPERATION
        ? signInRetry.execute(scope, request, signal) : mcpAuth.connectForWorker(scope, request, signal));
      registerTelegramGenerationStop(ui, store);
      registerVoiceReadMore(ui, store, readMoreTask);
      registerHearMessage(ui, store, newVoiceReplies);
      const schedules = new ScheduleService(store, scheduleTask, scheduleAdapter);
      const scheduling = new TelegramSchedulingIntegration({ service: schedules, prepareTarget: (target) => scheduleAdapter.prepare(target) });
      services.set("tandoor_scheduling", async (scope, request) => {
        if (!config.allowedUserIds.has(scope.id)) throw new Error("This schedule owner is no longer allowed.");
        return JSON.stringify(await scheduling.execute(scope, request));
      });
      inbox = new TelegramInbox(store, admissionTask, transcriptionTask);
      const commands = new TelegramCommands({
        ui, connectWorker, google, scheduling, mcpAuth,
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
    this.browser?.start();
    await this.ui.bot.api.deleteWebhook();
    if (this.stopping) return;
    console.log(`Tandoor is listening as @${this.ui.bot.botInfo.username}.`);
    const controller = new AbortControllerPolyfill();
    this.pollingController = controller;
    const polling = this.pollUpdates(controller);
    this.polling = polling;
    void this.workers.startKnownWorkers(this.prepareWorker).catch((error: unknown) =>
      console.warn("Could not enumerate existing workers:", error));
    try {
      await polling;
    } finally {
      if (this.polling === polling) {
        this.polling = undefined;
        this.pollingController = undefined;
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.pollingController?.abort();
    await this.polling?.catch(() => undefined);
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
