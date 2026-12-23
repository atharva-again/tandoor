import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, defineDocFamily, defineTask, type ConversationId, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { status as grpcStatus } from "@grpc/grpc-js";
import { isAdmitted, type AgentMessage } from "@tandoor/protocol";
import { isAgentResponse, restoreAttachment, storeAttachment, type ResponseAttachment } from "@tandoor/shared/agent-response";
import { isScheduledWorkTarget, scheduledWorkOwnerKey } from "@tandoor/shared/schedule-model";
import { isRecord } from "@tandoor/shared/validation";
import { conversationKey, type TelegramMessageIdentity } from "@tandoor/shared/scope";
import type { GatewayWorkStore } from "../gateway-work-store.js";
import { queueResponseDelivery, type ResponseDeliveryTask } from "./delivery-task.js";
import type { ReplyInput, TelegramReplyTask } from "./replies.js";
import { downloadTelegramAttachment, TELEGRAM_ATTACHMENT_BYTES, type TelegramAttachmentRef } from "./base.js";
import { telegramIdentityForTarget, telegramTarget } from "./destination.js";
import { clearReplyChoices, takeReplyChoice } from "./reply-choices.js";
import { ScheduleTimeZone } from "../scheduling/schedule-state.js";
import type { TelegramUI } from "./ui.js";
import { unary, type ConnectWorker } from "../workers/worker-client.js";
import type { VoiceJobOperation } from "../voice/voice-job-client.js";
import type { VoiceTranscriber } from "../voice/voice-transcriber.js";

type StoredMessage = Omit<AgentMessage, "attachments"> & {
  attachments: ResponseAttachment[];
};
type ReadyMessage = { kind: "ready"; message: StoredMessage; replyMode: "voice" | "text" };
type AwaitingTranscript = { kind: "awaiting-transcript"; message: StoredMessage; taskId: TaskId };
type PendingMessage = ReadyMessage | AwaitingTranscript | { kind: "legacy-voice"; message: StoredMessage };

export type TelegramAlbumItem = {
  messageId: number;
  timestampMs: number;
  caption: string;
  description: string;
  attachment?: TelegramAttachmentRef;
};

const TRANSCRIPTION_TIMEOUT_MS = 3 * 60_000;
// Telegram marks album members, but sends no album-complete update.
const ALBUM_QUIET_MS = 1_000;
const transcriptionFailure = "I couldn't transcribe that voice message. Please send it as text instead.";
const completed = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const aborted = { status: "terminal", outcome: { status: "aborted" } } as const;

type AdmissionInput = Pick<ReplyInput, "target" | "reference"> & { previous: TaskId | null; album?: true };
type AdmissionCheckpoint =
  | { phase: "collect-album" }
  | { phase: "prepare"; attempt: number }
  | { phase: "admit"; attempt: number };
type TranscriptionInput = Pick<AdmissionInput, "target" | "reference"> & { deadlineAt: number };

function transcribedMessage(message: StoredMessage, transcript: string): ReadyMessage {
  return {
    kind: "ready",
    replyMode: "text",
    message: { ...message, text: [message.text.trim(), transcript].filter(Boolean).join("\n\n"), attachments: [] },
  };
}

const InputReceipt = defineDocFamily<{ taskId: TaskId | null; pending: PendingMessage | null }, null>({
  // Existing receipts already have a delivery owner and must not admit again.
  kind: "tandoor.telegram-reply", version: 3, family: true, scope: "session",
  initial: () => ({ taskId: null, pending: null }),
  migrate({ taskId, pending }, fromVersion) {
    if (taskId !== null && typeof taskId !== "number") throw new Error("The legacy Telegram receipt is invalid.");
    const receiptId = taskId as TaskId | null;
    if (fromVersion === 1 || pending === null) return { taskId: receiptId, pending: null };
    if (!pending || typeof pending !== "object" || Array.isArray(pending)) {
      throw new Error("The legacy Telegram input is invalid.");
    }
    const { channel, requestId, conversationKey, senderId, senderName, chatId, timestampMs, text, attachments, voiceNote, voiceTranscript } = pending;
    const content = { text, attachments };
    if (!isAgentResponse(content) || typeof channel !== "string" || typeof requestId !== "string" ||
      typeof conversationKey !== "string" || typeof senderId !== "string" || typeof senderName !== "string" ||
      typeof chatId !== "string" || typeof timestampMs !== "number") {
      throw new Error("The legacy Telegram input is invalid.");
    }
    const message = { channel, requestId, conversationKey, senderId, senderName, chatId, timestampMs, ...content };
    if (voiceNote !== true) return { taskId: receiptId, pending: { kind: "ready", replyMode: "text", message } };
    return {
      taskId: receiptId,
      pending: typeof voiceTranscript === "string" && voiceTranscript
        ? transcribedMessage(message, voiceTranscript)
        : { kind: "legacy-voice", message },
    };
  },
  // Scrub legacy audio history when moving the input into the task-scoped document.
  checkpointWhen: () => true,
});
const TranscriptionAudio = defineDoc<{ data: string | null }>({
  kind: "tandoor.telegram-transcription-audio", version: 1, scope: "task",
  initial: () => ({ data: null }), checkpointWhen: () => true,
});
const AlbumDraft = defineDoc<{ items: TelegramAlbumItem[]; quietUntil: number }>({
  kind: "tandoor.telegram-album-draft", version: 1, scope: "task",
  initial: () => ({ items: [], quietUntil: 0 }), checkpointWhen: () => true,
});
const AdmissionLane = defineDocFamily<{ tail: TaskId | null }, null>({
  kind: "tandoor.telegram-admission-lane", version: 1, family: true, scope: "session",
  initial: () => ({ tail: null }), checkpointWhen: () => false,
});

function background(conversationId: ConversationId) {
  return { conversationId, ownership: { kind: "conversation" }, background: true } as const;
}

/** Voice processing must be runnable even while worker admissions ahead of it are stalled. */
export function createTelegramTranscriptionTask(ui: TelegramUI, transcriber: VoiceTranscriber) {
  return defineTask<TranscriptionInput, { phase: "transcribe"; operation: VoiceJobOperation }, null>({
    name: "tandoor.telegram-transcription", version: 1,
    initial: () => ({ phase: "transcribe", operation: "submit" }),
    phases: {
      transcribe: async ({ input, state, id }, runtime, context) => {
        const { target, reference, deadlineAt } = input;
        const key = reference.requestId;
        const identity = telegramIdentityForTarget(target);
        if (!ui.isAllowed(identity)) {
          await runtime.commit(() => aborted, context);
          return;
        }
        const step = await transcriber.advance(
          { scope: target.scope, requestId: key, deadlineAt },
          state.checkpoint.operation,
          async () => {
            const audio = await runtime.snapshot(TranscriptionAudio, id, context);
            if (!audio?.data) throw new Error("The voice message is invalid.");
            return Buffer.from(audio.data, "base64");
          },
          runtime,
        );
        if (step.kind === "retry") {
          await runtime.sleepUntil(step.at, { phase: "transcribe", operation: step.operation }, context);
          return;
        }
        const transcript = step.kind === "done" ? step.result.trim() : "";
        if (!transcript) {
          runtime.report(step.kind === "failed" ? step.error : new Error("No speech was recognized."));
          await runtime.commit(() => completed, context);
          return;
        }
        await runtime.commit(async (tx) => {
          const receipt = await tx.doc(InputReceipt, key, null);
          if (receipt.pending?.kind !== "awaiting-transcript" || receipt.pending.taskId !== id) return aborted;
          receipt.pending = transcribedMessage(receipt.pending.message, transcript);
          return completed;
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => aborted, context);
    },
  });
}

type TelegramTranscriptionTask = ReturnType<typeof createTelegramTranscriptionTask>;

async function queueTranscription(
  tx: Tx, task: TelegramTranscriptionTask, owner: TaskId, input: TranscriptionInput, message: StoredMessage,
): Promise<AwaitingTranscript> {
  const taskId = await tx.createTask(task, input, { ownership: { kind: "task", taskId: owner } });
  (await tx.doc(TranscriptionAudio, taskId)).data = message.attachments.length === 1
    ? message.attachments[0]?.data ?? null : null;
  return { kind: "awaiting-transcript", message: { ...message, attachments: [] }, taskId };
}

export function createTelegramAdmissionTask(
  ui: TelegramUI, connectWorker: ConnectWorker, replyTask: TelegramReplyTask, deliveryTask: ResponseDeliveryTask,
  transcriptionTask: TelegramTranscriptionTask,
) {
  return defineTask<AdmissionInput, AdmissionCheckpoint, null>({
    name: "tandoor.telegram-admission", version: 3,
    initial: (input) => input.album ? { phase: "collect-album" } : { phase: "prepare", attempt: 0 },
    migrate(input, checkpoint, version) {
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new Error("The legacy Telegram admission input is invalid.");
      }
      const { target, reference, previous } = input;
      if (!isScheduledWorkTarget(target) || !reference || typeof reference !== "object" || Array.isArray(reference) ||
        typeof reference.requestId !== "string" || typeof reference.conversationKey !== "string" ||
        (previous !== null && typeof previous !== "number")) {
        throw new Error("The legacy Telegram admission input is invalid.");
      }
      if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)) {
        throw new Error("The legacy Telegram admission checkpoint is invalid.");
      }
      const attempt = checkpoint.phase === "order" ? 0 : checkpoint.phase === "prepare" || checkpoint.phase === "admit"
        ? checkpoint.attempt : undefined;
      if (typeof attempt !== "number") {
        throw new Error("The legacy Telegram admission checkpoint is invalid.");
      }
      return {
        input: { target, reference: { requestId: reference.requestId, conversationKey: reference.conversationKey }, previous: previous as TaskId | null },
        checkpoint: { phase: version === 2 && checkpoint.phase === "admit" ? "admit" : "prepare", attempt },
      };
    },
    phases: {
      "collect-album": async ({ id, input, state }, runtime, context) => {
        const { target, reference } = input;
        if (!ui.isAllowed(telegramIdentityForTarget(target))) {
          await runtime.commit(() => aborted, context);
          return;
        }
        const draft = await runtime.snapshot(AlbumDraft, id, context);
        if (!draft?.items.length) throw new Error("The durable Telegram album is missing.");
        if (runtime.now() < draft.quietUntil) {
          await runtime.sleepUntil(draft.quietUntil, state.checkpoint, context);
          return;
        }
        const items = [...draft.items].sort((a, b) => a.messageId - b.messageId);
        const attachments: ResponseAttachment[] = [];
        const text: string[] = [];
        let bytes = 0;
        for (const item of items) {
          if (item.caption.trim()) text.push(item.caption);
          if (!item.attachment) {
            text.push(`[Sent a ${item.description} in the Telegram album.]`);
            continue;
          }
          try {
            const file = await downloadTelegramAttachment(ui.bot.api, ui.bot.token, item.attachment, runtime.signal);
            if (bytes + file.data.byteLength > TELEGRAM_ATTACHMENT_BYTES) {
              text.push(`Attachment unavailable: ${file.filename} exceeds the album's combined 20 MB limit.`);
              continue;
            }
            bytes += file.data.byteLength;
            attachments.push(storeAttachment(file));
          } catch (error) {
            runtime.signal.throwIfAborted();
            text.push(`Attachment unavailable: ${item.attachment.filename}: ${error instanceof Error ? error.message : "download failed."}`);
          }
        }
        await runtime.commit(async (tx) => {
          const current = await tx.doc(AlbumDraft, id);
          // More items may have arrived while these files were downloading.
          if (current.items.length !== items.length) {
            return { status: "sleeping", until: current.quietUntil, checkpoint: state.checkpoint };
          }
          const receipt = await tx.doc(InputReceipt, reference.requestId, null);
          receipt.pending = {
            kind: "ready", replyMode: "text",
            message: {
              ...reference, channel: "telegram", chatId: String(target.destination.chatId),
              senderId: target.actorId, senderName: target.senderName, timestampMs: items[0]!.timestampMs,
              text: text.join("\n"), attachments,
            },
          };
          await tx.retireDoc(AlbumDraft, id);
          return { status: "running", checkpoint: { phase: "prepare", attempt: 0 } };
        }, context);
      },
      prepare: async ({ id, input, state }, runtime, context) => {
        const { previous, target, reference } = input;
        const checkpoint = { phase: "admit", attempt: state.checkpoint.attempt } as const;
        await runtime.commit(async (tx) => {
          const receipt = await tx.doc(InputReceipt, reference.requestId, null);
          if (receipt.pending?.kind === "legacy-voice") {
            receipt.pending = await queueTranscription(tx, transcriptionTask, id, {
              target, reference, deadlineAt: runtime.now() + TRANSCRIPTION_TIMEOUT_MS,
            }, receipt.pending.message);
            return { status: "waiting", on: [receipt.pending.taskId], policy: "allSettled", checkpoint: state.checkpoint };
          }
          if (receipt.pending?.kind === "awaiting-transcript") {
            const child = await tx.task(receipt.pending.taskId);
            if (child && child.state.status !== "terminal") {
              return { status: "waiting", on: [child.id], policy: "allSettled", checkpoint: state.checkpoint };
            }
          }
          const prior = previous === null ? undefined : await tx.task(previous);
          if (receipt.pending?.kind === "awaiting-transcript") {
            // No transcript was committed. Handle every terminal outcome before waiting on the lane.
            receipt.pending = null;
            if (ui.isAllowed(telegramIdentityForTarget(target))) {
              await queueResponseDelivery(tx, deliveryTask, {
                target, deliveryId: reference.requestId, response: { text: transcriptionFailure, attachments: [] },
              }, background(runtime.conversationId));
            }
          }
          return prior && prior.state.status !== "terminal"
            ? { status: "waiting", on: [prior.id], policy: "allSettled", checkpoint }
            : { status: "running", checkpoint };
        }, context);
      },
      admit: async ({ input, state }, runtime, context) => {
        const { reference, target } = input;
        const key = reference.requestId;
        if (!ui.isAllowed(telegramIdentityForTarget(target))) {
          await runtime.commit(async (tx) => {
            (await tx.doc(InputReceipt, key, null)).pending = null;
            return aborted;
          }, context);
          return;
        }
        const pending = (await runtime.snapshot(InputReceipt, key, context))?.pending;
        if (pending === null) {
          await runtime.commit(() => completed, context);
          return;
        }
        if (pending?.kind !== "ready") throw new Error("The durable Telegram input is not ready for admission.");

        let failureMessage: string | undefined;
        let admitting = false;
        try {
          const worker = await connectWorker(target.scope);
          const timeZone = (await runtime.snapshot(ScheduleTimeZone, scheduledWorkOwnerKey(target), context))?.timeZone;
          const message = {
            ...pending.message, attachments: pending.message.attachments.map(restoreAttachment),
            ...(timeZone ? { timeZone } : {}),
          };
          admitting = true;
          const receipt = await unary(
            worker, "admitMessage", { message, onlyIfIdle: false }, { signal: runtime.signal, timeoutMs: 17 * 60_000 },
          );
          if (!isAdmitted(receipt)) throw new Error(`The worker did not admit the Telegram input (${receipt.status}).`);
        } catch (error) {
          runtime.signal.throwIfAborted();
          runtime.report(error);
          const status = error instanceof Error && "code" in error ? error.code : undefined;
          if (status === grpcStatus.RESOURCE_EXHAUSTED) {
            failureMessage = "Tandoor is busy. Please try again shortly.";
          } else if (status === grpcStatus.INVALID_ARGUMENT) {
            failureMessage = "Tandoor couldn't process this message. Please try again or send it as text.";
          } else if (admitting && status === grpcStatus.FAILED_PRECONDITION) {
            failureMessage = "Tandoor couldn't open your conversation history. Ask the administrator to check the worker logs and repair the conversation data, then resend this message.";
          } else {
            const { attempt } = state.checkpoint;
            await runtime.sleepUntil(runtime.now() + Math.min(60_000, 2_000 * 2 ** attempt), {
              phase: "admit", attempt: Math.min(attempt + 1, 5),
            }, context);
            return;
          }
        }
        await runtime.commit(async (tx) => {
          (await tx.doc(InputReceipt, key, null)).pending = null;
          const options = background(runtime.conversationId);
          if (failureMessage !== undefined) {
            await queueResponseDelivery(tx, deliveryTask, {
              target, deliveryId: key,
              response: { text: failureMessage, attachments: [] },
            }, options);
          } else {
            await tx.createTask(replyTask, {
              target,
              reference,
              ...(pending.replyMode === "voice" ? { voiceResponse: true } : {}),
            }, options);
          }
          return completed;
        }, context);
      },
    },
    abort: async ({ input }, runtime, context) => {
      await runtime.commit(async (tx) => {
        (await tx.doc(InputReceipt, input.reference.requestId, null)).pending = null;
        return aborted;
      }, context);
    },
  });
}

export class TelegramInbox {
  constructor(
    private readonly store: GatewayWorkStore,
    private readonly task: ReturnType<typeof createTelegramAdmissionTask>,
    private readonly transcriptionTask: TelegramTranscriptionTask,
  ) {}

  /** Record album members before acknowledgement, without waiting on the Telegram file API. */
  async acceptAlbumItem(
    groupId: string, item: TelegramAlbumItem, identity: TelegramMessageIdentity, senderName: string,
  ): Promise<void> {
    const { harness, rootId } = this.store;
    const reference = {
      requestId: `telegram:${identity.chatId}:album:${groupId}`, conversationKey: conversationKey(identity),
    };
    await harness.commit(async (tx) => {
      const receipt = await tx.doc(InputReceipt, reference.requestId, null);
      let id = receipt.taskId;
      if (id === null) {
        const lane = await tx.doc(AdmissionLane, reference.conversationKey, null);
        id = await tx.createTask(this.task, {
          reference, target: telegramTarget(identity, senderName), previous: lane.tail, album: true,
        }, background(rootId));
        receipt.taskId = lane.tail = id;
      } else {
        const task = await tx.task(id);
        if (!task || !("checkpoint" in task.state) || !isRecord(task.state.checkpoint) ||
          task.state.checkpoint.phase !== "collect-album") return;
      }
      const draft = await tx.doc(AlbumDraft, id);
      if (draft.items.some(({ messageId }) => messageId === item.messageId)) return;
      draft.items.push(item);
      draft.quietUntil = Date.now() + ALBUM_QUIET_MS;
    }, BACKGROUND_CONTEXT);
  }

  /** Accept locally before Telegram acknowledgement. Only admission, not runs, is ordered here. */
  async accept(message: AgentMessage, identity: TelegramMessageIdentity, voiceNote = false): Promise<void> {
    await this.record(message, identity, voiceNote);
  }

  async acceptChoice(
    identity: TelegramMessageIdentity, senderName: string, callbackId: string, token: string, index: number,
  ): Promise<boolean> {
    return this.record({
      channel: "telegram",
      requestId: `telegram:${identity.chatId}:reply-choice:${callbackId}`,
      conversationKey: conversationKey(identity),
      text: "", attachments: [],
      senderId: String(identity.senderId), senderName, chatId: String(identity.chatId), timestampMs: Date.now(),
    }, identity, false, { token, index });
  }

  private async record(
    message: AgentMessage, identity: TelegramMessageIdentity, voiceNote: boolean,
    choice?: { token: string; index: number },
  ): Promise<boolean> {
    const store = this.store;
    const { conversationKey, requestId } = message;
    return store.harness.commit(async (tx) => {
      const receipt = await tx.doc(InputReceipt, requestId, null);
      if (receipt.taskId !== null) return true;
      let text = message.text;
      if (choice) {
        const reply = await takeReplyChoice(tx, conversationKey, identity, choice.token, choice.index, Date.now());
        if (!reply) return false;
        text = reply;
      } else {
        await clearReplyChoices(tx, conversationKey);
      }
      const lane = await tx.doc(AdmissionLane, conversationKey, null);
      const stored = {
        ...message, text,
        attachments: message.attachments.map(storeAttachment),
      };
      const input: AdmissionInput = {
        reference: { conversationKey, requestId },
        target: telegramTarget(identity, message.senderName),
        previous: lane.tail,
      };
      const id = await tx.createTask(this.task, input, background(store.rootId));
      receipt.pending = voiceNote
        ? await queueTranscription(tx, this.transcriptionTask, id, {
          target: input.target, reference: input.reference,
          deadlineAt: Date.now() + TRANSCRIPTION_TIMEOUT_MS,
        }, stored)
        : { kind: "ready", replyMode: "text", message: stored };
      receipt.taskId = lane.tail = id;
      return true;
    }, BACKGROUND_CONTEXT);
  }
}
