import { InputFile } from "grammy";
import { randomBytes } from "node:crypto";
import type { AbortSignal as TelegramSignal } from "abort-controller";
import { RESPONSE_LIMITS, type AgentResponse, type ResponseAttachment, type ResponseButton } from "@tandoor/shared/agent-response";
import { splitTelegramText } from "./message-formatting.js";
import { safeTelegramFilename, type HearMessageOptions, type InlineKeyboardMarkup } from "./base.js";
import { telegramIdentityForTarget } from "./destination.js";
import type { ScheduledWorkTarget } from "@tandoor/shared/schedule-model";
import type { TelegramUI } from "./ui.js";
import type { ReplyChoiceOffer } from "./reply-choices.js";
import {
  formatRejected, mediaRejected, messageNotEditable, messageNotModified, telegramBadRequest, withTelegramDeadline,
} from "./send-policy.js";

export type ResponsePresentation = { statusMessageId: number; editMessageId?: number };
export type ResponseDeliveryAddress = {
  target: ScheduledWorkTarget;
  deliveryId: string;
  scheduleId?: string;
  scheduleTaskId?: number;
  presentation?: ResponsePresentation;
  replyToMessageId?: number;
};

// One album has one deadline: budget no more file bytes than a permitted standalone upload.
const ALBUM_BYTE_LIMIT = RESPONSE_LIMITS.fileBytes;
type MediaType = "photo" | "animation" | "video" | "document";
type SingleMediaType = Exclude<MediaType, "video">;
type MediaItem<T extends MediaType = MediaType> = { type: T; index: number };
type MediaRun<T extends MediaType> = [MediaItem<T>, ...MediaItem<T>[]];
type MediaGroup =
  | { group: "visual"; files: MediaRun<"photo" | "video"> }
  | { group: "document"; files: MediaRun<"document"> };
type TextPart = { kind: "text"; text: string };
type TextOperation = TextPart & { replay: "retry"; offer?: ReplyChoiceOffer; buttons?: ResponseButton[] };
type AlbumPart = { kind: "album" } & MediaGroup;
type FileOperation = { kind: "file"; file: MediaItem<SingleMediaType>; replay: "retry" | "once" };
export type LegacyTelegramDeliveryPart =
  | TextPart
  | { kind: "file"; file: MediaItem }
  | AlbumPart;
export type TelegramAlbumOperation = AlbumPart & { replay: "once" };
export type TelegramDeliveryOperation =
  | TextOperation
  | FileOperation
  | TelegramAlbumOperation;

export function standaloneFile({ type, index }: MediaItem, replay: FileOperation["replay"]): FileOperation {
  return { kind: "file", file: { type: type === "video" ? "document" : type, index }, replay };
}

function mediaType(attachment: ResponseAttachment, grouped: boolean): MediaType {
  const mime = attachment.mimeType.replace(/;.*/s, "").trim().toLowerCase();
  if (mime === "image/gif") return "animation";
  if (mime.startsWith("image/")) return "photo";
  if (grouped && mime === "video/mp4") return "video";
  return "document";
}

function attachmentAt(attachments: readonly ResponseAttachment[], index: number): ResponseAttachment {
  const attachment = attachments[index];
  if (!attachment) throw new Error("The planned Telegram attachment is missing.");
  return attachment;
}

function decodedBytes({ data }: ResponseAttachment): number {
  // Worker snapshots use canonical base64; measure decoded bytes without allocating a Buffer.
  return Buffer.byteLength(data, "base64");
}

export function albumFitsUploadBudget(album: TelegramAlbumOperation, attachments: readonly ResponseAttachment[]): boolean {
  return album.files.reduce((bytes, { index }) => bytes + decodedBytes(attachmentAt(attachments, index)), 0) <= ALBUM_BYTE_LIMIT;
}

function telegramFile(attachments: readonly ResponseAttachment[], index: number): InputFile {
  const attachment = attachmentAt(attachments, index);
  return new InputFile(Buffer.from(attachment.data, "base64"), safeTelegramFilename(attachment.filename));
}

/** Telegram text and attachment transport; its callers own checkpoints and retries. */
export class TelegramDelivery {
  constructor(private readonly ui: TelegramUI, private readonly playback?: HearMessageOptions) {}

  isAllowed(target: ScheduledWorkTarget): boolean {
    return this.ui.isAllowed(telegramIdentityForTarget(target));
  }

  plan({ text, attachments, choices, buttons }: AgentResponse, mode: "legacy" | "grouped"): TelegramDeliveryOperation[] {
    // Legacy checkpoints count these exact text chunks followed by individual files.
    const grouped = mode === "grouped";
    const textParts: TextOperation[] = text.trim()
      ? splitTelegramText(text).map((text) => ({ kind: "text", text, replay: "retry" }))
      : [];
    const lastText = textParts.at(-1);
    if (lastText) {
      if (buttons) lastText.buttons = buttons;
      const labels = buttons ? buttons.flatMap((button) => button.type === "reply" ? [button.label] : []) : choices;
      if (labels?.length) lastText.offer = { token: randomBytes(12).toString("hex"), choices: labels };
    }
    const parts: TelegramDeliveryOperation[] = textParts;
    // Group only consecutive compatible files, preserving the worker's attachment order.
    let open: { media: MediaGroup; bytes: number } | undefined;
    const flush = () => {
      if (!open) return;
      const { media } = open;
      parts.push(media.files.length === 1 ? standaloneFile(media.files[0], "retry") : { kind: "album", ...media, replay: "once" });
      open = undefined;
    };
    for (const [index, attachment] of attachments.entries()) {
      const type = mediaType(attachment, grouped);
      if (!grouped || type === "animation") {
        flush();
        parts.push(standaloneFile({ type, index }, "retry"));
        continue;
      }
      const bytes = decodedBytes(attachment);
      if (open && open.media.files.length < 10 && open.bytes + bytes <= ALBUM_BYTE_LIMIT) {
        const { media } = open;
        if (media.group === "document" && type === "document") {
          media.files.push({ type, index });
          open.bytes += bytes;
          continue;
        }
        if (media.group === "visual" && type !== "document") {
          media.files.push({ type, index });
          open.bytes += bytes;
          continue;
        }
      }
      flush();
      open = {
        bytes,
        media: type === "document"
          ? { group: "document", files: [{ type, index }] }
          : { group: "visual", files: [{ type, index }] },
      };
    }
    flush();
    return parts.length ? parts : [{ kind: "text", text: "(No text response.)", replay: "retry" }];
  }

  prepare(
    input: ResponseDeliveryAddress, part: TelegramDeliveryOperation, attachments: readonly ResponseAttachment[], editPreview: boolean,
  ): (signal: TelegramSignal) => Promise<unknown> {
    const { chatId } = telegramIdentityForTarget(input.target);
    const { api } = this.ui.bot;
    if (part.kind === "text") {
      const { offer } = part;
      const buttons = part.buttons ?? offer?.choices.map((label) => ({ type: "reply" as const, label })) ?? [];
      const rows: InlineKeyboardMarkup["inline_keyboard"] = [];
      // Callback indexes count only replies, not URL buttons.
      let replyIndex = 0;
      for (const button of buttons) {
        if (button.type === "url") rows.push([{ text: button.label, url: button.url }]);
        else {
          const index = replyIndex++;
          const text = offer?.choices[index];
          if (offer && text) rows.push([{ text, callback_data: `td-reply:${offer.token}:${index}` }]);
        }
      }
      rows.push(...(this.playback?.reply_markup.inline_keyboard ?? []));
      const options = rows.length ? { reply_markup: { inline_keyboard: rows } } : undefined;
      return (signal) => this.sendAnswer(chatId, input, part.text, editPreview, options, signal);
    }

    if (part.kind === "album") {
      const upload = <T extends "photo" | "video" | "document">({ type, index }: MediaItem<T>) => ({
        type, media: telegramFile(attachments, index),
      });
      const media = part.group === "visual"
        ? part.files.map(upload<"photo" | "video">)
        : part.files.map(upload<"document">);
      return (signal) => api.sendMediaGroup(chatId, media, {}, signal);
    }

    const { type, index } = part.file;
    const file = telegramFile(attachments, index);
    if (type === "document") return (signal) => api.sendDocument(chatId, file, {}, signal);
    return async (signal) => {
      try {
        if (type === "photo") await api.sendPhoto(chatId, file, {}, signal);
        else await api.sendAnimation(chatId, file, {}, signal);
      } catch (error) {
        if (!telegramBadRequest(error, mediaRejected)) throw error;
        await api.sendDocument(chatId, file, {}, signal);
      }
    };
  }

  private async sendAnswer(
    chatId: number, { replyToMessageId, presentation }: ResponseDeliveryAddress,
    text: string, editPreview: boolean, markup: { reply_markup: InlineKeyboardMarkup } | undefined, signal: TelegramSignal,
  ): Promise<void> {
    const { api } = this.ui.bot;
    // An audio failure notice should not invite another audio request.
    if (replyToMessageId !== undefined) {
      await api.sendMessage(chatId, text, { reply_parameters: { message_id: replyToMessageId } }, signal);
      return;
    }
    const messageId = editPreview ? presentation?.editMessageId : undefined;
    if (messageId === undefined) return this.sendText(chatId, text, markup, signal);

    const options = markup ?? { reply_markup: { inline_keyboard: [] } };
    for (const body of [{ markdown: text }, text]) {
      try {
        await api.editMessageText(chatId, messageId, body, options, signal);
        return;
      } catch (error) {
        if (telegramBadRequest(error, messageNotModified)) return;
        if (telegramBadRequest(error, messageNotEditable)) {
          if (typeof body === "string") await api.sendMessage(chatId, text, markup, signal);
          else await this.sendText(chatId, text, markup, signal);
          return;
        }
        if (typeof body === "string" || !telegramBadRequest(error, formatRejected)) throw error;
      }
    }
  }

  private async sendText(
    chatId: number, text: string, options: { reply_markup: InlineKeyboardMarkup } | undefined, signal: TelegramSignal,
  ): Promise<void> {
    const { api } = this.ui.bot;
    try { await api.sendRichMessage(chatId, { markdown: text }, options, signal); }
    catch (error) {
      if (!telegramBadRequest(error, formatRejected)) throw error;
      await api.sendMessage(chatId, text, options, signal);
    }
  }

  async cleanup(input: ResponseDeliveryAddress, keepPreview = false): Promise<void> {
    const presentation = input.presentation;
    if (!presentation) return;
    // An editable preview becomes the answer. Only a separate Stop/status message is disposable.
    if (keepPreview && presentation.editMessageId === presentation.statusMessageId) return;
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
