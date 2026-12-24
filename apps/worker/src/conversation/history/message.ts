import { AssistantEntry, UserEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { SCHEDULED_REQUEST_PREFIX } from "@tandoor/shared/scheduling-contract";
import { legacyTelegramText, telegramData } from "../telegram-entry.js";

export function historyMessage(entry: EntryRecord) {
  const message = entry.model?.[0];
  if (!message) return;
  const telegram = telegramData(entry);
  if (message.role === "user") {
    if (!telegram && entry.kind !== UserEntry.kind) return;
  } else if (message.role !== "assistant" || entry.kind !== AssistantEntry.kind) return;

  let text = telegram?.originalText;
  if (text === undefined) {
    const parts = typeof message.content === "string" ? [message.content]
      : message.content.flatMap(part => part.type === "text" ? [part.text] : []);
    text = telegram ? legacyTelegramText(parts) : parts.join("\n\n");
  }
  if (!text?.trim()) return;
  const role = telegram?.requestId?.startsWith(SCHEDULED_REQUEST_PREFIX) ? "scheduled" : message.role;
  return {
    entry: entry.id, role, text,
    timestamp: telegram?.timestampMs && telegram.timestampMs > 0 ? telegram.timestampMs : message.timestamp,
  } as const;
}

export type HistoryMessage = NonNullable<ReturnType<typeof historyMessage>>;
