import { defineTask, type TaskId } from "@earendil-works/pi-durable";
import type { MessageReference } from "../../shared/src/grpc.js";
import type { ScheduledWorkTarget } from "../../shared/src/schedule-model.js";
import { queueResponseDelivery, type ResponseDeliveryTask } from "./telegram-delivery-task.js";
import { discardTelegramStatus } from "./telegram-delivery.js";
import { telegramIdentityForTarget } from "./telegram-destination.js";
import { TelegramResponsePresenter } from "./telegram-response-presenter.js";
import { withTelegramDeadline } from "./telegram-send-policy.js";
import { speechText } from "./telegram-speech-text.js";
import { queueVoiceReply, type VoiceReplyTask } from "./telegram-voice-reply.js";
import { collectResponse, unary, type ConnectWorker } from "./worker-client.js";
import type { TelegramUI } from "./telegram-ui.js";

export type ReplyInput = { reference: MessageReference; target: ScheduledWorkTarget; voiceResponse?: boolean };
type ReplyCheckpoint =
  | { phase: "prepare" }
  | { phase: "watch"; statusMessageId?: number }
  | { phase: "done"; deliveryTaskId: TaskId };

export function createTelegramReplyTask(
  ui: TelegramUI, connectWorker: ConnectWorker, deliveryTask: ResponseDeliveryTask, voiceReplyTask?: VoiceReplyTask,
) {
  const completed = { status: "terminal", outcome: { status: "completed", result: null } } as const;
  return defineTask<ReplyInput, ReplyCheckpoint, null>({
    name: "tandoor.telegram-reply", version: 1,
    initial: () => ({ phase: "prepare" }),
    phases: {
      prepare: async ({ input }, runtime, context) => {
        const identity = telegramIdentityForTarget(input.target);
        if (!ui.isAllowed(identity)) {
          await runtime.commit(() => completed, context);
          return;
        }
        const status = await withTelegramDeadline((signal) => ui.bot.api.sendMessage(
          identity.chatId,
          "Click the button below to stop the response",
          {
            reply_markup: stopMarkup(ui, connectWorker, input),
          },
          signal,
        ), runtime.signal).catch(() => undefined);
        await runtime.commit(() => ({
          status: "running", checkpoint: {
            phase: "watch", ...(status ? { statusMessageId: status.message_id } : {}),
          },
        }), context);
      },
      watch: async ({ input, state, id }, runtime, context) => {
        const { target, reference } = input;
        const identity = telegramIdentityForTarget(target);
        const { statusMessageId } = state.checkpoint;
        if (!ui.isAllowed(identity)) {
          await discardTelegramStatus(ui, target, statusMessageId, runtime.signal);
          await runtime.commit(() => completed, context);
          return;
        }
        const presenter = statusMessageId === undefined ? undefined : new TelegramResponsePresenter(
          ui, identity, statusMessageId, stopMarkup(ui, connectWorker, input), runtime.signal,
        );
        let response;
        try {
          const worker = await connectWorker(target.scope);
          // Rebind buttons after restart without delaying observation.
          presenter?.restoreButtons();
          presenter?.update("**Thinking…**");
          response = await collectResponse(worker, reference, runtime.signal, (text) => presenter?.update(text));
        } catch (error) {
          runtime.signal.throwIfAborted();
          runtime.report(error);
          await runtime.sleepUntil(runtime.now() + 5_000, state.checkpoint, context);
          return;
        } finally {
          await presenter?.stop();
        }
        const presentation = presenter?.presentation();
        const delivery = {
          target, deliveryId: reference.requestId, response,
          ...(presentation ? { presentation } : {}),
        };
        let spokenText = "";
        if (voiceReplyTask && input.voiceResponse) {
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
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}

export type TelegramReplyTask = ReturnType<typeof createTelegramReplyTask>;

function stopMarkup(ui: TelegramUI, connectWorker: ConnectWorker, input: ReplyInput) {
  return { inline_keyboard: [[ui.pickerButton("Stop", async (identity) => {
    if (
      identity.chatId !== Number(input.target.destination.chatId) ||
      identity.senderId !== Number(input.target.actorId)
    ) return;
    const worker = await connectWorker(input.target.scope);
    await unary(worker, "cancelMessage", input.reference);
  })]] };
}
