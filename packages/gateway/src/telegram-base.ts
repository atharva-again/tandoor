import type { Api, Context } from "grammy";
import type { TelegramAttachment } from "../../shared/src/grpc.js";
import type { TelegramMessageIdentity } from "../../shared/src/scope.js";
import { withTelegramDeadline } from "./telegram-send-policy.js";

export type InlineKeyboardButton =
  | { text: string; callback_data: string; url?: never; copy_text?: never }
  | { text: string; url: string; callback_data?: never; copy_text?: never }
  | { text: string; copy_text: { text: string }; callback_data?: never; url?: never };
export interface InlineKeyboardMarkup { inline_keyboard: InlineKeyboardButton[][] }

export const hearMessageCallback = "hear-message";
export const audioPlaybackUnavailable = "Audio playback is not configured on this server.";
export const hearMessageOptions = {
  reply_markup: { inline_keyboard: [[{ text: "Hear This Message", callback_data: hearMessageCallback }]] },
} satisfies { reply_markup: InlineKeyboardMarkup };
export type HearMessageOptions = typeof hearMessageOptions;

export function telegramIdentity(ctx: Context): TelegramMessageIdentity | undefined {
  const message = ctx.message;
  if (!message || ctx.from?.id === undefined || message.chat.type !== "private") return undefined;
  return { chatId: message.chat.id, senderId: ctx.from.id, chatType: "private" };
}

export function callbackIdentity(ctx: Context) {
  const query = ctx.callbackQuery;
  if (!query || !("message" in query) || !query.message || query.message.chat.type !== "private") return undefined;
  const message = query.message;
  const identity: TelegramMessageIdentity = {
    chatId: message.chat.id, senderId: query.from.id, chatType: "private",
  };
  return { identity, messageId: message.message_id };
}

export function messageText(ctx: Context): string {
  const message = ctx.message;
  if (!message) return "";
  return ("text" in message ? message.text : undefined) ?? ("caption" in message ? message.caption : undefined) ?? "";
}

export function isGoogleCallbackUrl(value: string): boolean {
  if (value.length > 16_384) return false;
  try {
    const url = new URL(value);
    const localHttp = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return (url.protocol === "https:" || localHttp) && !url.username && !url.password &&
      (url.searchParams.has("code") || url.searchParams.has("error")) && url.searchParams.has("state");
  } catch { return false; }
}

export function mediaDescription(ctx: Context): string {
  const message = ctx.message;
  return message ? ["photo", "document", "video", "audio", "voice", "animation", "sticker", "video_note"]
    .find((kind) => kind in message) ?? "non-text" : "message";
}

export const TELEGRAM_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export type TelegramAttachmentRef = { fileId: string; filename: string; mimeType: string; fileSize?: number };

export async function downloadTelegramAttachment(
  api: Api, token: string, { fileId, filename, mimeType, fileSize }: TelegramAttachmentRef, signal?: AbortSignal,
): Promise<TelegramAttachment> {
  if (fileSize !== undefined && fileSize > TELEGRAM_ATTACHMENT_BYTES) {
    throw new Error("Telegram attachments larger than 20 MB are not supported.");
  }
  const file = signal ? await withTelegramDeadline((deadline) => api.getFile(fileId, deadline), signal) : await api.getFile(fileId);
  if (!file.file_path) throw new Error("Telegram provided no attachment download path.");
  let response: Response;
  const timeout = AbortSignal.timeout(30_000);
  try {
    response = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch { throw new Error("Could not download the Telegram attachment."); }
  if (!response.ok) throw new Error("Telegram could not provide the attachment.");
  const data = Buffer.from(await response.arrayBuffer());
  if (data.byteLength > TELEGRAM_ATTACHMENT_BYTES) throw new Error("Telegram attachments larger than 20 MB are not supported.");
  return { filename, mimeType, data };
}

export function telegramAttachmentRef(ctx: Context): TelegramAttachmentRef | undefined {
  const message = ctx.message;
  if (!message) return undefined;
  const ref = (file: { file_id: string; file_size?: number }, filename: string, mimeType: string): TelegramAttachmentRef => ({
    fileId: file.file_id, filename, mimeType, ...(file.file_size === undefined ? {} : { fileSize: file.file_size }),
  });
  if ("voice" in message && message.voice) {
    const voice = message.voice;
    return ref(voice, `voice-${message.message_id}.oga`, voice.mime_type || "audio/ogg");
  }
  if ("photo" in message && message.photo?.length) {
    const photo = message.photo.reduce((largest, current) => current.width * current.height > largest.width * largest.height ? current : largest);
    return ref(photo, `photo-${message.message_id}.jpg`, "image/jpeg");
  }
  if ("document" in message && message.document) {
    const file = message.document;
    return ref(file, file.file_name || `document-${message.message_id}`, file.mime_type || "application/octet-stream");
  }
  return undefined;
}

export async function telegramAttachments(ctx: Context, token: string): Promise<TelegramAttachment[]> {
  const ref = telegramAttachmentRef(ctx);
  return ref ? [await downloadTelegramAttachment(ctx.api, token, ref)] : [];
}

export function parseCommand(text: string, username: string) {
  const match = text.trim().match(/^\/([a-z0-9_]+)(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!match || (match[2] && match[2].toLowerCase() !== username.toLowerCase())) return undefined;
  return { name: match[1]!.toLowerCase(), args: match[3]?.trim() ?? "" };
}

export function senderName(ctx: Context): string {
  const from = ctx.from;
  return from ? [from.first_name, from.last_name].filter(Boolean).join(" ").trim() || from.username || String(from.id) : "Unknown";
}

export function isGoogleAccountEmail(value: unknown): value is string {
  return typeof value === "string" && value.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export function googleAccountButtonLabel(email: string): string {
  const characters = Array.from(email);
  return characters.length <= 64 ? email : `${characters.slice(0, 61).join("")}…`;
}

export function safeTelegramFilename(value: string): string {
  const name = value.replace(/\\/g, "/").split("/").pop() ?? "";
  return name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 120) || "attachment.bin";
}
