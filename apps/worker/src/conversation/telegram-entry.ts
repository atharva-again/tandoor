import type { EntryRecord } from "@earendil-works/pi-durable";
import type { AgentMessage } from "@tandoor/protocol";
import { isRecord } from "@tandoor/shared/validation";

const KIND = "tandoor.telegram.input";
export const ATTACHMENT_PROMPT = "Please inspect the attached file.";

export function telegramEntry(message: AgentMessage) {
  const { requestId, senderId, senderName, chatId, timestampMs, text } = message;
  return {
    kind: KIND,
    data: {
      requestId, senderId, senderName, chatId, timestampMs,
      originalText: text, channel: message.channel || "telegram", responseSnapshot: true,
    },
  };
}

export function telegramData(entry: EntryRecord) {
  if (entry.kind !== KIND) return;
  const data = isRecord(entry.data) ? entry.data : undefined;
  const string = (key: string) => typeof data?.[key] === "string" ? data[key] : undefined;
  return {
    requestId: string("requestId"), senderId: string("senderId"), senderName: string("senderName"),
    chatId: string("chatId"), channel: string("channel"), originalText: string("originalText"),
    timestampMs: typeof data?.timestampMs === "number" ? data.timestampMs : undefined,
  };
}

export function telegramActor(entry: EntryRecord) {
  const data = telegramData(entry);
  if (!data) return;
  const { senderId, chatId, senderName, channel, timestampMs, requestId } = data;
  if (!senderId || !/^\d{1,20}$/.test(senderId) || !chatId || !/^-?\d{1,20}$/.test(chatId) ||
    senderName === undefined || channel === undefined || requestId === undefined ||
    timestampMs === undefined || !Number.isFinite(timestampMs)) return;
  return { senderId, chatId, senderName, channel, timestampMs, requestId };
}

export function requiresSnapshot(entry: EntryRecord | undefined) {
  return isRecord(entry?.data) && entry.data.responseSnapshot === true;
}

// Older entries stored only the rendered prompt: optional clock, user text, then attachment paths.
export function legacyTelegramText([first, second, third]: string[]) {
  const clock = /^<tandoor-time>\n(?:Message sent: .+|(?:Scheduled occurrence due: .+\n)?Scheduled run started: .+)\n<\/tandoor-time>$/;
  const attachment = "Telegram attachment saved at ";
  const hasClock = first && second && !second.startsWith(attachment) && clock.test(first);
  const text = hasClock ? second : first;
  if (text === ATTACHMENT_PROMPT && (hasClock ? third : second)?.startsWith(attachment)) return;
  return text;
}
