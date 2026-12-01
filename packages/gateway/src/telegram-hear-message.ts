import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDocFamily, type TaskId } from "@earendil-works/pi-durable";
import type { RichBlock, RichText } from "grammy/types";
import type { GatewayWorkStore } from "./gateway-work-store.js";
import { audioPlaybackUnavailable, callbackIdentity, hearMessageCallback } from "./telegram-base.js";
import { telegramTarget } from "./telegram-destination.js";
import { TelegramReceiptWriteFailed } from "./telegram-receipt.js";
import { withTelegramDeadline } from "./telegram-send-policy.js";
import type { TelegramUI } from "./telegram-ui.js";
import { queueVoiceReply, type VoiceReplyTask } from "./telegram-voice-reply.js";

type HearRequest = { callbackId: string; taskId: TaskId; expiresAt: number };
const HearRequests = defineDocFamily<{ messages: Record<string, HearRequest> }, null>({
  kind: "tandoor.telegram-hear-requests",
  version: 1,
  family: true,
  scope: "session",
  initial: () => ({ messages: {} }),
  checkpointWhen: () => true,
});
const REQUEST_RETENTION_MS = 10 * 60_000;
const MAX_SPEECH_CHARACTERS = 12_000;

function inlineText(text: RichText | undefined): string {
  if (typeof text === "string") return text;
  if (Array.isArray(text)) return text.map(inlineText).join("");
  if (!text) return "";
  if ("text" in text) return inlineText(text.text);
  if (text.type === "custom_emoji") return text.alternative_text;
  if (text.type === "mathematical_expression") return text.expression;
  return "";
}

/** Read the rendered message rather than retaining a second copy of every reply. */
function blockText(blocks: RichBlock[]): string {
  return blocks.map((block) => {
    switch (block.type) {
      case "list":
        return block.items.map((item) => [
          item.has_checkbox ? (item.is_checked ? "Done:" : "Not done:") : item.value === undefined ? "" : item.label,
          blockText(item.blocks),
        ].filter(Boolean).join(" ")).join("\n");
      case "table":
        return [
          inlineText(block.caption),
          ...block.cells.map((row) => row.map((cell) => inlineText(cell.text)).filter(Boolean).join("; ")),
        ].filter(Boolean).join("\n");
      case "details":
        return [inlineText(block.summary), blockText(block.blocks)].filter(Boolean).join("\n");
      case "mathematical_expression":
        return block.expression;
      case "buttons":
      case "thinking":
        return "";
      default:
        if ("text" in block) return inlineText(block.text);
        if ("blocks" in block) return blockText(block.blocks);
        if ("caption" in block) return inlineText(block.caption?.text);
        return "";
    }
  }).filter(Boolean).join("\n");
}

export function registerHearMessage(ui: TelegramUI, store: GatewayWorkStore, task?: VoiceReplyTask): void {
  ui.bot.callbackQuery(hearMessageCallback, async (ctx) => {
    const callback = callbackIdentity(ctx);
    const { message, id: callbackId } = ctx.callbackQuery;
    const answer = (text: string) => withTelegramDeadline((signal) =>
      ctx.answerCallbackQuery({ text }, signal),
    ).catch(() => undefined);
    let notice = "This message is no longer available to read aloud.";
    if (callback && callback.identity.chatId === callback.identity.senderId && ui.isAllowed(callback.identity) &&
      message && "from" in message && message.from?.id === ui.bot.botInfo.id &&
      message.reply_markup?.inline_keyboard.some((row) =>
        row.some((button) => "callback_data" in button && button.callback_data === hearMessageCallback))) {
      if (!task) {
        await answer(audioPlaybackUnavailable);
        return;
      }
      const remainingKeyboard = message.reply_markup.inline_keyboard.map((row) =>
        row.filter((button) => !("callback_data" in button && button.callback_data === hearMessageCallback)),
      ).filter((row) => row.length > 0);
      const spoken = (message.rich_message ? blockText(message.rich_message.blocks) : message.text ?? "").trim();
      if (!spoken) {
        notice = "This message has no text to read aloud.";
      } else if (Array.from(spoken).length > MAX_SPEECH_CHARACTERS) {
        notice = "This message is too long to read aloud.";
      } else {
        const { identity, messageId } = callback;
        try {
          const queued = await store.harness.commit(async (tx) => {
            const now = Date.now();
            const { messages } = await tx.doc(HearRequests, String(identity.chatId), null);
            for (const [key, request] of Object.entries(messages)) {
              if (request.expiresAt <= now) delete messages[key];
            }
            const previous = messages[messageId];
            if (previous?.callbackId === callbackId) return false;
            const existing = previous && await tx.task(previous.taskId);
            if (previous && existing && existing.state.status !== "terminal") {
              previous.callbackId = callbackId;
              return false;
            }
            const taskId = await queueVoiceReply(tx, task, {
              conversationId: store.rootId, ownership: { kind: "conversation" }, background: true,
            }, {
              target: telegramTarget(identity, ""),
              deliveryId: `telegram:hear:${identity.chatId}:${messageId}:${callbackId}`,
              replyToMessageId: messageId,
              sourceMarkupAfterAudio: { inline_keyboard: remainingKeyboard },
              response: { text: "", attachments: [] },
            }, spoken, now);
            messages[messageId] = { callbackId, taskId, expiresAt: now + REQUEST_RETENTION_MS };
            return true;
          }, BACKGROUND_CONTEXT);
          notice = queued ? "Preparing audio…" : "Audio already requested.";
        } catch (error) {
          throw new TelegramReceiptWriteFailed("Could not durably accept the Hear This Message callback.", { cause: error });
        }
      }
    }
    await answer(notice);
  });
}
