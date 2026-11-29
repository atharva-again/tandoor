import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDocFamily, defineTask, type TaskId } from "@earendil-works/pi-durable";
import { status as grpcStatus } from "@grpc/grpc-js";
import { isAdmitted, type AgentMessage } from "../../shared/src/grpc.js";
import { restoreAttachment, storeAttachment, type ResponseAttachment } from "../../shared/src/agent-response.js";
import type { TelegramMessageIdentity } from "../../shared/src/scope.js";
import type { GatewayWorkStore } from "./gateway-work-store.js";
import type { ResponseDeliveryTask } from "./response-delivery.js";
import type { ReplyInput, TelegramReplyTask } from "./telegram-replies.js";
import { telegramIdentityForTarget, telegramTarget } from "./telegram-destination.js";
import type { TelegramUI } from "./telegram-ui.js";
import { unary, type ConnectWorker } from "./worker-client.js";
import {
  VoiceTranscriber,
  VoiceTranscriptionBusy,
  VoiceTranscriptionMissing,
  VoiceTranscriptionUnavailable,
} from "./voice-transcriber.js";

type StoredMessage = Omit<AgentMessage, "attachments"> & {
  attachments: ResponseAttachment[];
  voiceNote?: boolean;
  voiceTranscript?: string;
};

const InputReceipt = defineDocFamily<{ taskId: number | null; pending: StoredMessage | null }, null>({
  // Existing receipts already have a delivery owner and must not admit again.
  kind: "tandoor.telegram-reply", version: 2, family: true, scope: "session",
  initial: () => ({ taskId: null, pending: null }),
  migrate(value) {
    const { taskId } = value;
    if (taskId !== null && typeof taskId !== "number") throw new Error("The legacy Telegram receipt is invalid.");
    return { taskId, pending: null };
  },
  // Voice audio is private payload, not receipt history. Once it is no longer
  // needed, checkpoint the smaller value so SQLite drops the prior audio revision.
  checkpointWhen(value) {
    const pending = value.pending;
    if (pending === null) return true;
    return typeof pending === "object" && pending !== null && !Array.isArray(pending) &&
      pending.voiceNote === true && typeof pending.voiceTranscript === "string" &&
      Array.isArray(pending.attachments) && pending.attachments.length === 0;
  },
});
const AdmissionLane = defineDocFamily<{ tail: number | null }, null>({
  kind: "tandoor.telegram-admission-lane", version: 1, family: true, scope: "session",
  initial: () => ({ tail: null }), checkpointWhen: () => false,
});

export function createTelegramAdmissionTask(
  ui: TelegramUI, connectWorker: ConnectWorker, replyTask: TelegramReplyTask, deliveryTask: ResponseDeliveryTask,
  transcriber: VoiceTranscriber,
) {
  return defineTask<ReplyInput & { previous: number | null },
    { phase: "order" } | { phase: "admit"; attempt: number; voiceSubmitted: boolean }, null>({
    name: "tandoor.telegram-admission", version: 1,
    initial: () => ({ phase: "order" }),
    phases: {
      order: async ({ input }, runtime, context) => {
        await runtime.commit(async (tx) => {
          const prior = input.previous === null ? undefined : await tx.task(input.previous as TaskId);
          const checkpoint = { phase: "admit", attempt: 0, voiceSubmitted: false } as const;
          return prior && prior.state.status !== "terminal"
            ? { status: "waiting", on: [prior.id], policy: "allSettled", checkpoint }
            : { status: "running", checkpoint };
        }, context);
      },
      admit: async ({ input, state }, runtime, context) => {
        const { reference, target } = input;
        const key = reference.requestId;
        const allowed = ui.isAllowed(telegramIdentityForTarget(target));
        let rejected = false;
        let failureMessage: string | undefined;
        if (allowed) {
          const pending = (await runtime.snapshot(InputReceipt, key, context))?.pending;
          if (!pending) throw new Error("The durable Telegram input is missing.");
          let text = pending.text;
          if (pending.voiceNote) {
            try {
              let transcript = pending.voiceTranscript;
              if (transcript === undefined) {
                if (pending.attachments.length !== 1) throw new Error("The voice message is invalid.");
                if (!state.checkpoint.voiceSubmitted) {
                  await transcriber.submit(
                    target.scope,
                    Buffer.from(pending.attachments[0]!.data, "base64"),
                    key,
                    runtime.signal,
                  );
                  await runtime.commit(async () => ({
                    status: "running",
                    checkpoint: { ...state.checkpoint, voiceSubmitted: true },
                  }), context);
                  return;
                }
                const result = await transcriber.status(target.scope, key, runtime.signal);
                if (result.state === "failed") {
                  if (result.retryable) {
                    await runtime.sleepUntil(runtime.now() + 2_000, {
                      ...state.checkpoint,
                      voiceSubmitted: false,
                    }, context);
                    return;
                  }
                  throw new Error(result.error || "Shruti could not transcribe the voice note.");
                }
                if (result.state !== "done") {
                  await runtime.sleepUntil(runtime.now() + 2_000, state.checkpoint, context);
                  return;
                }
                const freshTranscript = result.text;
                await runtime.commit(async (tx) => {
                  const receipt = await tx.doc(InputReceipt, key, null);
                  if (!receipt.pending) throw new Error("The durable Telegram input is missing.");
                  receipt.pending.voiceTranscript = freshTranscript;
                  receipt.pending.attachments = [];
                  return { status: "running", checkpoint: state.checkpoint };
                }, context);
                transcript = freshTranscript;
              }
              if (!transcript) throw new Error("No speech was recognized.");
              text = [text.trim(), transcript].filter(Boolean).join("\n\n");
            } catch (error) {
              runtime.signal.throwIfAborted();
              runtime.report(error);
              if (error instanceof VoiceTranscriptionMissing) {
                await runtime.sleepUntil(runtime.now() + 2_000, {
                  ...state.checkpoint,
                  voiceSubmitted: false,
                }, context);
                return;
              }
              if (error instanceof VoiceTranscriptionUnavailable || error instanceof VoiceTranscriptionBusy) {
                await runtime.sleepUntil(runtime.now() + 2_000, {
                  phase: "admit",
                  attempt: state.checkpoint.attempt,
                  voiceSubmitted: state.checkpoint.voiceSubmitted,
                }, context);
                return;
              }
              await runtime.commit(async (tx) => {
                (await tx.doc(InputReceipt, key, null)).pending = null;
                await tx.createTask(deliveryTask, {
                  target,
                  deliveryId: key,
                  response: {
                    text: "I couldn't transcribe that voice message. Please send it as text instead.",
                    attachments: [],
                  },
                }, {
                  conversationId: runtime.conversationId,
                  ownership: { kind: "conversation" },
                  background: true,
                });
                return { status: "terminal", outcome: { status: "completed", result: null } };
              }, context);
              return;
            }
          }
          try {
            const worker = await connectWorker(target.scope);
            const message = {
              ...pending,
              text,
              attachments: pending.voiceNote ? [] : pending.attachments.map(restoreAttachment),
            };
            const receipt = await unary(
              worker,
              "admitMessage",
              { message, onlyIfIdle: false },
              { signal: runtime.signal, timeoutMs: 17 * 60_000 },
            );
            if (!isAdmitted(receipt)) throw new Error(`The worker did not admit the Telegram input (${receipt.status}).`);
          } catch (error) {
            runtime.signal.throwIfAborted();
            runtime.report(error);
            const status = error instanceof Error && "code" in error ? error.code : undefined;
            rejected = status === grpcStatus.INVALID_ARGUMENT ||
              status === grpcStatus.RESOURCE_EXHAUSTED;
            if (status === grpcStatus.RESOURCE_EXHAUSTED) {
              failureMessage = pending.voiceNote
                ? "Voice transcription is busy. Please try again shortly."
                : "Tandoor is busy. Please try again shortly.";
            }
            if (!rejected) {
              const { attempt } = state.checkpoint;
              await runtime.sleepUntil(runtime.now() + Math.min(60_000, 2_000 * 2 ** attempt), {
                phase: "admit", attempt: Math.min(attempt + 1, 5), voiceSubmitted: state.checkpoint.voiceSubmitted,
              }, context);
              return;
            }
          }
        }
        await runtime.commit(async (tx) => {
          (await tx.doc(InputReceipt, key, null)).pending = null;
          const options = { conversationId: runtime.conversationId, ownership: { kind: "conversation" }, background: true } as const;
          if (!allowed) return { status: "terminal", outcome: { status: "aborted" } };
          if (rejected) {
            await tx.createTask(deliveryTask, {
              target, deliveryId: key,
              response: {
                text: failureMessage ??
                  "Tandoor couldn't process this message. Please try again or send it as text.",
                attachments: [],
              },
            }, options);
          } else {
            await tx.createTask(replyTask, { target, reference }, options);
          }
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
      },
    },
    abort: async ({ input }, runtime, context) => {
      await runtime.commit(async (tx) => {
        (await tx.doc(InputReceipt, input.reference.requestId, null)).pending = null;
        return { status: "terminal", outcome: { status: "aborted" } };
      }, context);
    },
  });
}

export class TelegramInbox {
  constructor(
    private readonly store: GatewayWorkStore,
    private readonly task: ReturnType<typeof createTelegramAdmissionTask>,
  ) {}

  /** Accept locally before Telegram acknowledgement. Only admission, not runs, is ordered here. */
  async accept(message: AgentMessage, identity: TelegramMessageIdentity, voiceNote = false): Promise<void> {
    const store = this.store;
    const { conversationKey, requestId } = message;
    await store.harness.commit(async (tx) => {
      const receipt = await tx.doc(InputReceipt, requestId, null);
      if (receipt.taskId !== null) return;
      const lane = await tx.doc(AdmissionLane, conversationKey, null);
      receipt.pending = {
        ...message,
        attachments: message.attachments.map(storeAttachment),
        voiceNote,
      };
      receipt.taskId = await tx.createTask(this.task, {
        reference: { conversationKey, requestId },
        target: telegramTarget(identity, message.senderName),
        previous: lane.tail,
      }, { conversationId: store.rootId, ownership: { kind: "conversation" }, background: true });
      lane.tail = receipt.taskId;
    }, BACKGROUND_CONTEXT);
  }
}
