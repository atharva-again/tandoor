import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineTask, type TaskId } from "@earendil-works/pi-durable";
import type { AgentResponse } from "../../shared/src/agent-response.js";
import type { MessageReference } from "../../shared/src/grpc.js";
import { isRecord, isScheduledWorkTarget, type ScheduledWorkTarget } from "../../shared/src/schedule-model.js";
import type { TelegramMessageIdentity } from "../../shared/src/scope.js";
import type { GatewayWorkStore } from "./gateway-work-store.js";
import { callbackIdentity } from "./telegram-base.js";
import { queueResponseDelivery, type ResponseDeliveryTask } from "./telegram-delivery-task.js";
import { discardTelegramStatus } from "./telegram-delivery.js";
import { telegramIdentityForTarget } from "./telegram-destination.js";
import { fallbackStopCallback, startTelegramProgress, TelegramResponsePresenter, type ProgressMode } from "./telegram-response-presenter.js";
import { TelegramReceiptWriteFailed } from "./telegram-receipt.js";
import { deliveryRetryDelay, withTelegramDeadline } from "./telegram-send-policy.js";
import { speechText } from "./telegram-speech-text.js";
import { queueVoiceReply, type VoiceReplyTask } from "./telegram-voice-reply.js";
import { collectResponse, unary, type ConnectWorker } from "./worker-client.js";
import type { TelegramUI } from "./telegram-ui.js";
import type { BrowserService } from "./browser-service.js";

export type ReplyInput = { reference: MessageReference; target: ScheduledWorkTarget; voiceResponse?: boolean };
type ReplyCheckpoint =
  | { phase: "prepare" }
  | ({ phase: "watch" } & (ProgressMode | { statusMessageId?: never; draftFormat?: never }))
  | { phase: "done"; deliveryTaskId: TaskId };
const replyTaskName = "tandoor.telegram-reply";
const completed = { status: "terminal", outcome: { status: "completed", result: null } } as const;

export function createTelegramStopTask(ui: TelegramUI, connectWorker: ConnectWorker, browser?: BrowserService) {
  return defineTask<ReplyInput & { statusMessageId?: number }, { phase: "cancel"; attempt: number }, null>({
    name: "tandoor.telegram-reply-stop", version: 1,
    initial: () => ({ phase: "cancel", attempt: 0 }),
    phases: {
      cancel: async ({ input, state }, runtime, context) => {
        const { target, reference, statusMessageId } = input;
        const { attempt } = state.checkpoint;
        const cleanup = attempt === 0
          ? discardTelegramStatus(ui, target, statusMessageId, runtime.signal) : undefined;
        let retry = false;
        try {
          await browser?.cancel(target.scope.id, reference.requestId);
          const worker = await connectWorker(target.scope);
          await unary(worker, "cancelMessage", reference, { signal: runtime.signal, timeoutMs: 15_000 });
        } catch (error) {
          runtime.signal.throwIfAborted();
          runtime.report(error);
          if (attempt >= 5) throw error;
          retry = true;
        } finally {
          await cleanup;
        }
        if (retry) {
          await runtime.sleepUntil(runtime.now() + deliveryRetryDelay(attempt), { phase: "cancel", attempt: attempt + 1 }, context);
          return;
        }
        await runtime.commit(() => completed, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}

export function createTelegramReplyTask(
  ui: TelegramUI, connectWorker: ConnectWorker, deliveryTask: ResponseDeliveryTask,
  stopTask: ReturnType<typeof createTelegramStopTask>, useNativeStop: boolean,
  retryHasPrompt: (owner: string, task: string) => Promise<boolean>, voiceReplyTask?: VoiceReplyTask,
  browser?: BrowserService,
) {
  async function hasSignInPrompt({ target, reference }: ReplyInput): Promise<boolean> {
    return browser?.hasPrompt(target.scope.id, reference.requestId) ||
      await retryHasPrompt(target.scope.id, reference.requestId);
  }

  return defineTask<ReplyInput, ReplyCheckpoint, null>({
    name: replyTaskName, version: 1,
    initial: () => ({ phase: "prepare" }),
    phases: {
      prepare: async ({ input, id }, runtime, context) => {
        const identity = telegramIdentityForTarget(input.target);
        if (!ui.isAllowed(identity)) {
          await runtime.commit(() => completed, context);
          return;
        }
        // The durable reply task ID is also the draft ID, so Stop can be routed after a restart.
        const progress = await hasSignInPrompt(input)
          ? undefined : await startTelegramProgress(ui, identity.chatId, id, runtime.signal, useNativeStop);
        await runtime.commit(() => ({
          status: "running", checkpoint: { phase: "watch", ...progress },
        }), context);
      },
      watch: async ({ input, state, id }, runtime, context) => {
        const { target, reference } = input;
        const identity = telegramIdentityForTarget(target);
        const { statusMessageId, draftFormat } = state.checkpoint;
        if (!ui.isAllowed(identity)) {
          await discardTelegramStatus(ui, target, statusMessageId, runtime.signal);
          await runtime.commit(() => completed, context);
          return;
        }
        let response: AgentResponse | undefined;
        if (!await hasSignInPrompt(input)) {
          const presenter = statusMessageId !== undefined || draftFormat !== undefined
            ? new TelegramResponsePresenter(ui, identity, id, state.checkpoint, runtime.signal,
              () => !browser?.hasPrompt(target.scope.id, reference.requestId))
            : undefined;
          presenter?.start();
          try {
            const worker = await connectWorker(target.scope);
            ({ response } = await collectResponse(worker, reference, runtime.signal, (text) => presenter?.update(text)));
          } catch (error) {
            runtime.signal.throwIfAborted();
            if (!await hasSignInPrompt(input)) {
              runtime.report(error);
              await runtime.sleepUntil(runtime.now() + 5_000, state.checkpoint, context);
              return;
            }
          } finally {
            await presenter?.stop();
          }
          if (response && await hasSignInPrompt(input)) response = undefined;
        }
        await browser?.finish(target.scope.id, reference.requestId).catch(() => undefined);
        // A confirmed prompt is the reply, even if observation of the worker failed.
        if (!response) {
          await discardTelegramStatus(ui, target, statusMessageId, runtime.signal);
          await runtime.commit(() => completed, context);
          return;
        }
        const delivery = {
          target, deliveryId: reference.requestId, response,
          ...(statusMessageId === undefined ? {} : {
            presentation: { statusMessageId, editMessageId: statusMessageId },
          }),
        };
        let spokenText = "";
        // Button-bearing answers need a text message; normal audio playback stays available.
        if (voiceReplyTask && input.voiceResponse && !response.choices && !response.buttons) {
          try { spokenText = speechText(response.text); }
          catch (error) { runtime.report(error); }
        }
        await runtime.commit(async (tx) => {
          const options = { ownership: { kind: "task", taskId: id } } as const;
          const deliveryTaskId = voiceReplyTask && spokenText
            ? await queueVoiceReply(tx, voiceReplyTask, options, delivery, spokenText, runtime.now())
            : await queueResponseDelivery(tx, deliveryTask, delivery, options);
          return {
            status: "waiting", on: [deliveryTaskId], policy: "allSettled",
            checkpoint: { phase: "done", deliveryTaskId },
          };
        }, context);
      },
      done: async ({ state }, runtime, context) => {
        const [outcome] = await runtime.outcomes([state.checkpoint.deliveryTaskId], context);
        if (outcome?.status !== "completed") throw new Error("Telegram response delivery did not complete.");
        await runtime.commit(() => completed, context);
      },
    },
    abort: async ({ input, state }, runtime, context) => {
      const checkpoint = "checkpoint" in state ? state.checkpoint : undefined;
      await runtime.commit(async (tx) => {
        if (checkpoint && checkpoint.phase !== "done") {
          const statusMessageId = checkpoint.phase === "watch" ? checkpoint.statusMessageId : undefined;
          await tx.createTask(stopTask, {
            ...input, ...(statusMessageId === undefined ? {} : { statusMessageId }),
          }, { ownership: { kind: "conversation" }, background: true });
        }
        return { status: "terminal", outcome: { status: "aborted" } };
      }, context);
    },
  });
}

export type TelegramReplyTask = ReturnType<typeof createTelegramReplyTask>;

export function registerTelegramGenerationStop(ui: TelegramUI, store: GatewayWorkStore): void {
  async function stop(identity: TelegramMessageIdentity, draftId: number): Promise<void> {
    if (!ui.isAllowed(identity) || !Number.isSafeInteger(draftId) || draftId <= 0) return;
    try {
      const id = draftId as TaskId;
      const task = await store.harness.getTask(id, BACKGROUND_CONTEXT);
      if (task?.kind !== replyTaskName || task.abortRequested || !("checkpoint" in task.state) ||
        !isRecord(task.state.checkpoint) || task.state.checkpoint.phase === "done" ||
        !isRecord(task.input) || !isScheduledWorkTarget(task.input.target)) return;
      const owner = telegramIdentityForTarget(task.input.target);
      if (owner.chatId !== identity.chatId || owner.senderId !== identity.senderId) return;
      await store.harness.abortTask(id, BACKGROUND_CONTEXT);
    } catch (error) {
      throw new TelegramReceiptWriteFailed("Could not durably accept the Telegram Stop request.", { cause: error });
    }
  }

  ui.bot.on("stopped_message_generation", async (ctx) => {
    const { chat, draft_id, message_thread_id } = ctx.stoppedMessageGeneration;
    if (chat.type !== "private" || message_thread_id !== undefined) return;
    // Native Stop identifies the private chat, not a separate sender.
    await stop({ chatId: chat.id, senderId: chat.id, chatType: "private" }, draft_id);
  });
  ui.bot.callbackQuery(fallbackStopCallback, async (ctx) => {
    const callback = callbackIdentity(ctx);
    if (callback) await stop(callback.identity, Number(ctx.match[1]));
    await withTelegramDeadline((signal) => ctx.answerCallbackQuery({}, signal)).catch(() => undefined);
  });
}
