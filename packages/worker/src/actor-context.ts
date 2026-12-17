import type { Context } from "@earendil-works/chord/context";
import { LiveDoc, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { conversationKey } from "../../shared/src/scope.js";

export interface TelegramRunContext {
  conversationKey: string;
  actorId: string;
  senderName: string;
  chatId: string;
  channel: string;
  timestampMs: number;
  requestId: string;
}

/** Resolve the Telegram actor and destination from this run's placed inputs. */
export async function telegramEntriesForRun(api: ToolExecutionApi, context: Context) {
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  const inputs = live?.run?.inputs;
  if (!inputs?.length) throw new Error("No active Telegram message owns this run.");

  // Read the entries for this run's submissions, rather than scanning from run.first
  // through the transcript tail (which may include unrelated later entries).
  return api.commit(async (tx) => {
    const result = [];
    for (const submissionId of inputs) {
      const submission = await tx.submission(submissionId);
      if (
        !submission ||
        submission.type !== "input" ||
        submission.status !== "placed" ||
        submission.conversationId !== api.conversationId
      ) {
        throw new Error("This run is not tied to a Telegram sender.");
      }
      const entry = await tx.entry(submission.entry);
      if (!entry) throw new Error("This run is not tied to a Telegram sender.");
      result.push(entry);
    }
    return result;
  }, context);
}

export async function telegramContextForRun(
  api: ToolExecutionApi, context: Context, { interactiveOnly = false }: { interactiveOnly?: boolean } = {},
): Promise<TelegramRunContext> {
  const telegramInputs: TelegramRunContext[] = [];
  for (const { kind, data } of await telegramEntriesForRun(api, context)) {
    if (kind !== "tandoor.telegram.input" || typeof data !== "object" || data === null || Array.isArray(data)) continue;
    const { senderId, chatId, senderName, channel, timestampMs, requestId } = data;
    if (
      typeof senderId !== "string" ||
      !/^\d{1,20}$/.test(senderId) ||
      typeof chatId !== "string" ||
      !/^-?\d{1,20}$/.test(chatId) ||
      typeof senderName !== "string" ||
      typeof channel !== "string" ||
      typeof requestId !== "string" ||
      typeof timestampMs !== "number" ||
      !Number.isFinite(timestampMs)
    ) continue;
    if (interactiveOnly && !requestId.startsWith("telegram:")) {
      throw new Error("This action requires a live Telegram request, not a scheduled run.");
    }
    telegramInputs.push({
      conversationKey: conversationKey({ chatId: Number(chatId), senderId: Number(senderId), chatType: "private" }),
      actorId: senderId,
      senderName,
      chatId,
      channel,
      timestampMs,
      requestId,
    });
  }

  const [first] = telegramInputs;
  if (!first) {
    throw new Error("This run is not tied to a Telegram sender. Account-bound integrations are unavailable.");
  }
  if (telegramInputs.some((input) => input.actorId !== first.actorId)) {
    throw new Error("This run includes messages from multiple people. Ask again in a fresh message before using a personal account.");
  }
  if (
    telegramInputs.some(
      (input) => input.chatId !== first.chatId || input.channel !== first.channel,
    )
  ) {
    throw new Error("This run includes messages from multiple Telegram destinations. Ask again in a fresh message.");
  }
  return first;
}

