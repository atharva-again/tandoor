import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineTask } from "@earendil-works/pi-durable";
import { InputFile } from "grammy";
import type { ScheduledWorkTarget } from "../../shared/src/schedule-model.js";
import type { GatewayWorkStore } from "./gateway-work-store.js";
import { deliveryRetryDelay } from "./response-delivery.js";
import { revokeSchedulesForDestination } from "./schedule-state.js";
import { callbackIdentity, type HearMessageOptions } from "./telegram-base.js";
import { telegramIdentityForTarget, telegramTarget } from "./telegram-destination.js";
import { TELEGRAM_TEXT_LIMIT } from "./telegram-message-formatting.js";
import { TelegramReceiptWriteFailed } from "./telegram-receipt.js";
import { sendTelegramOnce, TELEGRAM_UPLOAD_TIMEOUT_MS, withTelegramDeadline } from "./telegram-send-policy.js";
import type { TelegramUI } from "./telegram-ui.js";
import { claimVoiceCallback, readVoiceContinuation, VoiceReplyExpired, voiceReadMorePattern } from "./telegram-voice-continuation.js";

const notices = {
  rejected: "Could not send the full reply. You can tap Read More to try again.",
  unconfirmed: "Could not confirm delivery of the full reply.",
};

type ReadMoreInput = { target: ScheduledWorkTarget; token: string };
type Notice = keyof typeof notices;
type ReadMorePart = "reply" | Notice;
type ReadMoreCheckpoint =
  | { phase: "send"; part: ReadMorePart; attempt: number }
  | { phase: "send-intent"; part: ReadMorePart };
const completed = { status: "terminal", outcome: { status: "completed", result: null } } as const;

function afterFailedSend(part: ReadMorePart, notice: Notice) {
  // An unconfirmed notice is never replayed, including after a restart.
  return part === "reply"
    ? { status: "running", checkpoint: { phase: "send", part: notice, attempt: 0 } } as const
    : completed;
}

export function createTelegramReadMoreTask(ui: TelegramUI, playback?: HearMessageOptions) {
  const { api } = ui.bot;
  return defineTask<ReadMoreInput, ReadMoreCheckpoint, null>({
    name: "tandoor.telegram-read-more", version: 1,
    initial: () => ({ phase: "send", part: "reply", attempt: 0 }),
    phases: {
      send: async ({ input, state }, runtime, context) => {
        const { target, token } = input;
        const identity = telegramIdentityForTarget(target);
        const reply = ui.isAllowed(identity)
          ? await readVoiceContinuation(runtime, token, target.actorId, runtime.now(), context)
          : undefined;
        if (!reply) {
          await runtime.commit(() => completed, context);
          return;
        }
        const { chatId } = identity;
        const { text, expiresAt } = reply;
        const { part, attempt } = state.checkpoint;
        const timeout = part === "reply" ? TELEGRAM_UPLOAD_TIMEOUT_MS : 8_000;
        const result = await sendTelegramOnce(runtime, () => runtime.commit(() => ({
          status: "running", checkpoint: { phase: "send-intent", part },
        }), context), (signal) => {
          if (part !== "reply") return api.sendMessage(chatId, notices[part], {}, signal);
          return text.length <= TELEGRAM_TEXT_LIMIT
            ? api.sendMessage(chatId, text, playback, signal)
            : api.sendDocument(chatId, new InputFile(Buffer.from(text), "reply.md"), {}, signal);
        }, () => Math.min(timeout, expiresAt - runtime.now()));
        if (result.kind === "unconfirmed" || result.kind === "rejected") {
          const notice = result.kind;
          await runtime.commit(() => afterFailedSend(part, notice), context);
          return;
        }
        if (result.kind === "retry") {
          const at = runtime.now() + deliveryRetryDelay(attempt, result.minimumDelayMs);
          if (at < expiresAt) {
            await runtime.sleepUntil(at, { phase: "send", part, attempt: Math.min(attempt + 1, 12) }, context);
            return;
          }
        }
        await runtime.commit(async (tx) => {
          if (result.kind === "unreachable") await revokeSchedulesForDestination(tx, target);
          return completed;
        }, context);
      },
      "send-intent": async ({ state }, runtime, context) => {
        await runtime.commit(() => afterFailedSend(state.checkpoint.part, "unconfirmed"), context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}

export function registerVoiceReadMore(
  ui: TelegramUI, store: GatewayWorkStore, task: ReturnType<typeof createTelegramReadMoreTask>,
): void {
  // Register before the generic picker fallback so the poller owns acknowledgement.
  ui.bot.callbackQuery(voiceReadMorePattern, async (ctx) => {
    const callback = callbackIdentity(ctx);
    const token = ctx.match[1];
    let expired = true;
    if (callback && ui.isAllowed(callback.identity) && token) {
      const { identity } = callback;
      try {
        await store.harness.commit(async (tx) => {
          if (!await claimVoiceCallback(tx, token, String(identity.senderId), ctx.callbackQuery.id, Date.now())) return;
          await tx.createTask(task, { target: telegramTarget(identity, ""), token }, {
            conversationId: store.rootId, ownership: { kind: "conversation" }, background: true,
          });
        }, BACKGROUND_CONTEXT);
        expired = false;
      } catch (error) {
        if (!(error instanceof VoiceReplyExpired)) {
          throw new TelegramReceiptWriteFailed("Could not durably accept the Read More callback.", { cause: error });
        }
      }
    }
    await withTelegramDeadline((signal) =>
      ctx.answerCallbackQuery(expired ? { text: "This Read More button has expired." } : undefined, signal),
    ).catch(() => undefined);
  });
}
