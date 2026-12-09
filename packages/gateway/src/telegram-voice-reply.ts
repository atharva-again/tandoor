import { randomBytes } from "node:crypto";
import { defineDoc, defineTask, type TaskId, type TaskOptions, type Tx } from "@earendil-works/pi-durable";
import { InputFile } from "grammy";
import type { InlineKeyboardMarkup } from "grammy/types";
import type { ResponseAttachment } from "../../shared/src/agent-response.js";
import { queueResponseDelivery, type ResponseDeliveryInput, type ResponseDeliveryTask } from "./telegram-delivery-task.js";
import { revokeSchedulesForDestination } from "./schedule-state.js";
import { audioPlaybackUnavailable } from "./telegram-base.js";
import { discardTelegramStatus } from "./telegram-delivery.js";
import { telegramIdentityForTarget } from "./telegram-destination.js";
import {
  classifyTelegramSendFailure, deliveryRetryDelay, messageNotModified, sendTelegramOnce, telegramBadRequest, withTelegramDeadline,
} from "./telegram-send-policy.js";
import type { TelegramUI } from "./telegram-ui.js";
import { discardVoiceContinuation, publishVoiceContinuation, voiceReadMoreCallback } from "./telegram-voice-continuation.js";
import { isRetryableVoiceError, type VoiceJobOperation } from "./voice-job-client.js";
import type { VoiceSynthesizer } from "./voice-synthesizer.js";

const SYNTHESIS_TIMEOUT_MS = 5 * 60_000;
const MAX_UPLOAD_ATTEMPTS = 3;
const MAX_BUTTON_REMOVAL_ATTEMPTS = 3;
const CAPTION_LIMIT = 1024;
const completed = { status: "terminal", outcome: { status: "completed", result: null } } as const;

type VoiceReplyAddress = Pick<ResponseDeliveryInput, "target" | "deliveryId" | "presentation" | "replyToMessageId"> & {
  sourceMarkupAfterAudio?: InlineKeyboardMarkup;
};
// Older checkpoints have no provider and must never be replayed against hosted synthesis.
type VoiceReplyInput = VoiceReplyAddress & { token: string; deadlineAt: number; provider?: "sarvam" };
type Handoff = "original" | "attachments" | "unconfirmed";
type VoiceReplyCheckpoint =
  | { phase: "synthesize"; operation: "start" | VoiceJobOperation }
  | { phase: "upload"; attempt: number }
  | { phase: "upload-intent" }
  | { phase: "remove-hear-button"; attempt: number }
  | { phase: "handoff"; reply: Handoff }
  | { phase: "done"; deliveryTaskId: TaskId };

// Separate text from files so synthesis and upload retries do not load attachment bytes.
const ReplyText = defineDoc<{ original: string; spoken: string }>({
  kind: "tandoor.telegram-voice-reply-text", version: 1, scope: "task",
  initial: () => ({ original: "", spoken: "" }), checkpointWhen: () => true,
});
const ReplyFiles = defineDoc<{ attachments: ResponseAttachment[] }>({
  kind: "tandoor.telegram-voice-reply-files", version: 1, scope: "task",
  initial: () => ({ attachments: [] }), checkpointWhen: () => true,
});

export async function queueVoiceReply(
  tx: Tx, task: VoiceReplyTask, options: TaskOptions,
  { response, ...address }: VoiceReplyAddress & Pick<ResponseDeliveryInput, "response">,
  spoken: string, now: number,
) {
  const id = await tx.createTask(task, {
    ...address,
    provider: "sarvam",
    token: randomBytes(8).toString("hex"), deadlineAt: now + SYNTHESIS_TIMEOUT_MS,
  }, options);
  Object.assign(await tx.doc(ReplyText, id), { original: response.text, spoken });
  if (response.attachments.length) (await tx.doc(ReplyFiles, id)).attachments = response.attachments;
  return id;
}

function captionFor({ original, spoken }: Readonly<{ original: string; spoken: string }>) {
  if (Array.from(original).length <= CAPTION_LIMIT) return { caption: original, continuation: false };
  const characters = Array.from(spoken);
  return {
    caption: characters.length <= CAPTION_LIMIT ? spoken : `${characters.slice(0, CAPTION_LIMIT - 1).join("").trimEnd()}…`,
    continuation: true,
  };
}

function handoff(reply: Handoff) {
  return { phase: "handoff", reply } as const;
}

async function settleVoiceUpload(tx: Tx, id: TaskId, reply: Exclude<Handoff, "original">) {
  // Only the continuation, when published, still needs the original text.
  await tx.retireDoc(ReplyText, id);
  return { status: "running", checkpoint: handoff(reply) } as const;
}

export function createVoiceReplyTask(
  ui: TelegramUI, synthesizer: VoiceSynthesizer | undefined, deliveryTask: ResponseDeliveryTask,
) {
  const { api } = ui.bot;
  const playbackFailure = synthesizer
    ? "Could not send audio for this message. You can tap Hear This Message to try again."
    : audioPlaybackUnavailable;
  return defineTask<VoiceReplyInput, VoiceReplyCheckpoint, null>({
    name: "tandoor.telegram-voice-reply",
    version: 1,
    initial: () => ({ phase: "synthesize", operation: "start" }),
    phases: {
      synthesize: async ({ input, state, id }, runtime, context) => {
        const { target, presentation, deliveryId, deadlineAt } = input;
        const identity = telegramIdentityForTarget(target);
        const statusId = presentation?.statusMessageId;
        if (!ui.isAllowed(identity)) {
          await discardTelegramStatus(ui, target, statusId, runtime.signal);
          await runtime.commit(() => completed, context);
          return;
        }
        if (!synthesizer || input.provider !== "sarvam") {
          await runtime.commit(() => ({ status: "running", checkpoint: handoff("original") }), context);
          return;
        }
        const { operation } = state.checkpoint;
        const [step] = await Promise.all([
          synthesizer.advance(
            { scope: target.scope, requestId: deliveryId, deadlineAt },
            operation === "start" ? "submit" : operation,
            async () => {
              const text = await runtime.snapshot(ReplyText, id, context);
              if (!text) throw new Error("The voice reply text is missing.");
              return text.spoken;
            }, runtime,
          ),
          operation === "start" && statusId !== undefined
            ? withTelegramDeadline((signal) => api.editMessageText(
              identity.chatId, statusId, "Preparing voice reply…", { reply_markup: { inline_keyboard: [] } }, signal,
            ), runtime.signal).catch(() => undefined)
            : undefined,
        ]);
        if (step.kind === "retry") {
          await runtime.sleepUntil(step.at, { phase: "synthesize", operation: step.operation }, context);
        } else if (step.kind === "done") {
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "upload", attempt: 0 } }), context);
        } else {
          runtime.report(step.error);
          await runtime.commit(() => ({ status: "running", checkpoint: handoff("original") }), context);
        }
      },
      upload: async ({ input, state, id }, runtime, context) => {
        const { target, token, deliveryId, deadlineAt, presentation, replyToMessageId } = input;
        const identity = telegramIdentityForTarget(target);
        const fallback = (until?: number) => runtime.commit(async (tx) => {
          await discardVoiceContinuation(tx, token);
          const checkpoint = handoff("original");
          return until === undefined
            ? { status: "running", checkpoint }
            : { status: "sleeping", until, checkpoint };
        }, context);
        if (!ui.isAllowed(identity)) {
          await discardTelegramStatus(ui, target, presentation?.statusMessageId, runtime.signal);
          await runtime.commit(async (tx) => {
            await discardVoiceContinuation(tx, token);
            return completed;
          }, context);
          return;
        }
        const remaining = deadlineAt - runtime.now();
        if (!synthesizer || input.provider !== "sarvam" || remaining <= 0) {
          await fallback();
          return;
        }
        let audio: Buffer;
        try {
          audio = await synthesizer.readAudio(target.scope, deliveryId,
            AbortSignal.any([runtime.signal, AbortSignal.timeout(remaining)]));
        } catch (error) {
          runtime.signal.throwIfAborted();
          const retryAt = runtime.now() + 2_000;
          if (isRetryableVoiceError(error) && retryAt < deadlineAt) {
            await runtime.sleepUntil(retryAt, state.checkpoint, context);
          } else {
            runtime.report(error);
            await fallback();
          }
          return;
        }
        const text = await runtime.snapshot(ReplyText, id, context);
        if (!text) throw new Error("The voice reply text is missing.");
        const { caption, continuation } = replyToMessageId === undefined
          ? captionFor(text)
          : { caption: "", continuation: false };
        const options = replyToMessageId === undefined
          ? {
            caption,
            ...(continuation
              ? { reply_markup: { inline_keyboard: [[{ text: "Read More", callback_data: voiceReadMoreCallback(token) }]] } }
              : {}),
          }
          : { reply_parameters: { message_id: replyToMessageId } };
        const result = await sendTelegramOnce(runtime, () => runtime.commit(async (tx) => {
          if (continuation) {
            await publishVoiceContinuation(tx, token, target.actorId, text.original, runtime.now(), runtime.conversationId);
          }
          return { status: "running", checkpoint: { phase: "upload-intent" } };
        }, context), (signal) => api.sendVoice(
          identity.chatId, new InputFile(audio, "voice.ogg"), options, signal,
        ), replyToMessageId === undefined ? undefined : () => deadlineAt - runtime.now());
        switch (result.kind) {
          case "sent":
            await runtime.commit(async (tx) => {
              if (input.sourceMarkupAfterAudio && replyToMessageId !== undefined) {
                await tx.retireDoc(ReplyText, id);
                // Record the confirmed upload before editing the source, so retries never resend the audio.
                return { status: "running", checkpoint: { phase: "remove-hear-button", attempt: 0 } };
              }
              return settleVoiceUpload(tx, id, "attachments");
            }, context);
            break;
          case "unconfirmed":
            await runtime.commit((tx) => settleVoiceUpload(tx, id, "unconfirmed"), context);
            break;
          case "retry": {
            const { attempt } = state.checkpoint;
            const retryAt = runtime.now() + deliveryRetryDelay(attempt, result.minimumDelayMs);
            if (retryAt < deadlineAt && attempt + 1 < MAX_UPLOAD_ATTEMPTS) {
              await runtime.sleepUntil(retryAt, { phase: "upload", attempt: attempt + 1 }, context);
            } else {
              await fallback(retryAt);
            }
            break;
          }
          case "unreachable":
            await discardTelegramStatus(ui, target, presentation?.statusMessageId, runtime.signal);
            await runtime.commit(async (tx) => {
              await revokeSchedulesForDestination(tx, target);
              await discardVoiceContinuation(tx, token);
              return completed;
            }, context);
            break;
          case "expired":
          case "rejected":
            await fallback();
        }
      },
      "upload-intent": async ({ id }, runtime, context) => {
        await runtime.commit((tx) => settleVoiceUpload(tx, id, "unconfirmed"), context);
      },
      "remove-hear-button": async ({ input, state }, runtime, context) => {
        const { replyToMessageId, sourceMarkupAfterAudio, deadlineAt } = input;
        const identity = telegramIdentityForTarget(input.target);
        if (replyToMessageId !== undefined && sourceMarkupAfterAudio && ui.isAllowed(identity)) {
          try {
            await withTelegramDeadline((signal) => api.editMessageReplyMarkup(
              identity.chatId, replyToMessageId, { reply_markup: sourceMarkupAfterAudio }, signal,
            ), runtime.signal);
          } catch (error) {
            runtime.signal.throwIfAborted();
            if (!telegramBadRequest(error, messageNotModified)) {
              runtime.report(error);
              const failure = classifyTelegramSendFailure(error);
              const { attempt } = state.checkpoint;
              if ((failure.kind === "retry" || failure.kind === "unconfirmed") && attempt + 1 < MAX_BUTTON_REMOVAL_ATTEMPTS) {
                const retryAt = runtime.now() + deliveryRetryDelay(attempt, failure.kind === "retry" ? failure.minimumDelayMs : undefined);
                if (retryAt < deadlineAt + 60_000) {
                  await runtime.sleepUntil(retryAt, { phase: "remove-hear-button", attempt: attempt + 1 }, context);
                  return;
                }
              }
            }
          }
        }
        await runtime.commit(() => ({ status: "running", checkpoint: handoff("attachments") }), context);
      },
      handoff: async ({ input, state, id }, runtime, context) => {
        const { target, deliveryId, presentation, replyToMessageId } = input;
        const { reply } = state.checkpoint;
        const [text, files] = await Promise.all([
          reply === "original" ? runtime.snapshot(ReplyText, id, context) : undefined,
          runtime.snapshot(ReplyFiles, id, context),
        ]);
        const attachments = [...(files?.attachments ?? [])];
        if (reply === "attachments" && !attachments.length) {
          await discardTelegramStatus(ui, target, presentation?.statusMessageId, runtime.signal);
          await runtime.commit(() => completed, context);
          return;
        }
        if (reply === "original" && !text) throw new Error("The voice reply text is missing.");
        const status = reply === "original" ? presentation : presentation && { statusMessageId: presentation.statusMessageId };
        const fallback = reply === "unconfirmed" ? "Could not confirm delivery of the voice reply."
          : replyToMessageId !== undefined ? playbackFailure
          : text?.original ?? "";
        await runtime.commit(async (tx) => {
          const deliveryTaskId = await queueResponseDelivery(tx, deliveryTask, {
            target, deliveryId,
            response: { text: reply === "attachments" ? "" : fallback, attachments },
            ...(status ? { presentation: status } : {}),
            ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
          }, { ownership: { kind: "task", taskId: id } });
          if (text) await tx.retireDoc(ReplyText, id);
          if (files) await tx.retireDoc(ReplyFiles, id);
          return { status: "waiting", on: [deliveryTaskId], policy: "allSettled", checkpoint: { phase: "done", deliveryTaskId } };
        }, context);
      },
      done: async ({ state }, runtime, context) => {
        const [outcome] = await runtime.outcomes([state.checkpoint.deliveryTaskId], context);
        if (outcome?.status !== "completed") throw new Error("Telegram response delivery did not complete.");
        await runtime.commit(() => completed, context);
      },
    },
    abort: async ({ input, state }, runtime, context) => {
      if (state.checkpoint.phase !== "done") {
        await discardTelegramStatus(ui, input.target, input.presentation?.statusMessageId);
      }
      await runtime.commit(async (tx) => {
        // Only a pre-intent upload may have an unpublished continuation left by a rate-limited attempt.
        if (state.checkpoint.phase === "upload") await discardVoiceContinuation(tx, input.token);
        return { status: "terminal", outcome: { status: "aborted" } };
      }, context);
    },
  });
}

export type VoiceReplyTask = ReturnType<typeof createVoiceReplyTask>;
