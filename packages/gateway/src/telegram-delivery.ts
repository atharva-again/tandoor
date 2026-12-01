import { InputFile } from "grammy";
import type { AbortSignal as TelegramSignal } from "abort-controller";
import type { AgentResponse } from "../../shared/src/agent-response.js";
import { splitTelegramText } from "./telegram-message-formatting.js";
import { safeTelegramFilename, type HearMessageOptions } from "./telegram-base.js";
import type { DeliveryDisposition, DeliveryFailure, ResponseDeliveryAdapter, ResponseDeliveryAddress, ResponseDeliveryInput } from "./response-delivery.js";
import { telegramIdentityForTarget } from "./telegram-destination.js";
import type { ScheduledWorkTarget } from "../../shared/src/schedule-model.js";
import type { TelegramUI } from "./telegram-ui.js";
import {
  classifyTelegramSendFailure, formatRejected, mediaRejected, messageNotEditable, messageNotModified,
  TELEGRAM_UPLOAD_TIMEOUT_MS, telegramBadRequest, withTelegramDeadline,
} from "./telegram-send-policy.js";

/** Telegram text and attachment transport; its callers own checkpoints and retries. */
export class TelegramDelivery implements ResponseDeliveryAdapter {
  constructor(private readonly ui: TelegramUI, private readonly playback?: HearMessageOptions) {}

  isAllowed(target: ScheduledWorkTarget): boolean {
    return this.ui.isAllowed(telegramIdentityForTarget(target));
  }

  private chunks({ text, attachments }: AgentResponse): string[] {
    return text.trim() ? splitTelegramText(text) : attachments.length ? [] : ["(No text response.)"];
  }

  partCount(response: AgentResponse): number {
    return this.chunks(response).length + response.attachments.length;
  }

  sendPart(input: ResponseDeliveryInput, index: number, signal: AbortSignal): Promise<void> {
    return withTelegramDeadline((deadline) => this.send(input, index, deadline), signal, TELEGRAM_UPLOAD_TIMEOUT_MS);
  }

  private async send(input: ResponseDeliveryInput, index: number, sendSignal: TelegramSignal): Promise<void> {
    const identity = telegramIdentityForTarget(input.target);
    const options = {};
    const { api } = this.ui.bot;
    const chunks = this.chunks(input.response);
    if (index < chunks.length) {
      const text = chunks[index]!;
      // An audio failure notice should not invite another audio request.
      if (input.replyToMessageId !== undefined) {
        await api.sendMessage(identity.chatId, text, { reply_parameters: { message_id: input.replyToMessageId } }, sendSignal);
        return;
      }
      if (index === 0 && input.presentation?.editMessageId !== undefined) {
        const messageId = input.presentation.editMessageId;
        const options = this.playback ?? { reply_markup: { inline_keyboard: [] } };
        try {
          await api.editMessageText(identity.chatId, messageId, { markdown: text }, options, sendSignal);
        } catch (error) {
          if (telegramBadRequest(error, messageNotModified)) return;
          if (telegramBadRequest(error, messageNotEditable)) {
            await this.sendText(identity.chatId, text, sendSignal);
            return;
          }
          if (!telegramBadRequest(error, formatRejected)) throw error;
          try {
            await api.editMessageText(identity.chatId, messageId, text, options, sendSignal);
          } catch (plainError) {
            if (telegramBadRequest(plainError, messageNotModified)) return;
            if (!telegramBadRequest(plainError, messageNotEditable)) throw plainError;
            await api.sendMessage(identity.chatId, text, this.playback, sendSignal);
          }
        }
      } else {
        await this.sendText(identity.chatId, text, sendSignal);
      }
      return;
    }
    const attachment = input.response.attachments[index - chunks.length];
    if (!attachment) throw new Error("The response part does not exist.");
    const file = new InputFile(Buffer.from(attachment.data, "base64"), safeTelegramFilename(attachment.filename));
    const mime = attachment.mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
    if (mime.startsWith("image/")) {
      try {
        if (mime === "image/gif") await api.sendAnimation(identity.chatId, file, options, sendSignal);
        else await api.sendPhoto(identity.chatId, file, options, sendSignal);
        return;
      } catch (error) {
        if (!telegramBadRequest(error, mediaRejected)) throw error;
      }
    }
    await api.sendDocument(identity.chatId, file, options, sendSignal);
  }

  classifyFailure(error: unknown): DeliveryFailure {
    const failure = classifyTelegramSendFailure(error);
    // Multipart replies intentionally retry ambiguous sends; voice uploads do not.
    return failure.kind === "unconfirmed" ? { kind: "retry" } : failure;
  }

  private async sendText(chatId: number, text: string, signal: TelegramSignal): Promise<void> {
    const { api } = this.ui.bot;
    try { await api.sendRichMessage(chatId, { markdown: text }, this.playback, signal); }
    catch (error) {
      if (!telegramBadRequest(error, formatRejected)) throw error;
      await api.sendMessage(chatId, text, this.playback, signal);
    }
  }

  async cleanup(input: ResponseDeliveryAddress, disposition: DeliveryDisposition): Promise<void> {
    const presentation = input.presentation;
    if (!presentation) return;
    // An editable preview becomes the answer. Only a separate Stop/status message is disposable.
    if (disposition.kind === "delivered" && presentation.editMessageId === presentation.statusMessageId &&
      this.chunks(disposition.response).length) return;
    await discardTelegramStatus(this.ui, input.target, presentation.statusMessageId);
  }
}

export async function discardTelegramStatus(
  ui: TelegramUI, target: ScheduledWorkTarget, messageId?: number, signal?: AbortSignal,
): Promise<void> {
  if (messageId === undefined) return;
  const { chatId } = telegramIdentityForTarget(target);
  await withTelegramDeadline((deadline) => ui.bot.api.deleteMessage(chatId, messageId, deadline), signal)
    .catch(() => undefined);
}
