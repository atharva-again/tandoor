import { GrammyError } from "grammy";
import type { InlineKeyboardMarkup } from "grammy/types";
import type { TelegramMessageIdentity } from "../../shared/src/scope.js";
import { previewText, splitTelegramText } from "./telegram-message-formatting.js";
import type { TelegramUI } from "./telegram-ui.js";
import { formatRejected, telegramBadRequest, withTelegramDeadline } from "./telegram-send-policy.js";

const thinkingText = "Thinking…";
const nativeStop = { can_stop: true };
export const fallbackStopCallback = /^td-stop:([1-9][0-9]*)$/;

function fallbackStopMarkup(draftId: number): InlineKeyboardMarkup {
  return { inline_keyboard: [[{ text: "Stop", style: "danger", callback_data: `td-stop:${draftId}` }]] };
}

// These fields also appear in the persisted reply checkpoint.
export type ProgressMode =
  | { statusMessageId: number; draftFormat?: never }
  | { statusMessageId?: never; draftFormat: "rich" | "plain" };

function draftRejected(error: unknown): boolean {
  // Do not create a second message when Telegram might already have accepted the draft.
  return error instanceof GrammyError && [400, 404, 405, 501].includes(error.error_code);
}

export async function startTelegramProgress(
  ui: TelegramUI, chatId: number, draftId: number, signal: AbortSignal, useNativeStop: boolean,
): Promise<ProgressMode | undefined> {
  const { api } = ui.bot;
  if (useNativeStop) {
    try {
      await withTelegramDeadline((deadline) => api.sendRichMessageDraft(
        chatId, draftId, { blocks: [{ type: "paragraph", text: thinkingText }] }, nativeStop, deadline,
      ), signal);
      return { draftFormat: "rich" };
    } catch (error) {
      signal.throwIfAborted();
      if (!draftRejected(error)) return { draftFormat: "rich" };
    }
    try {
      // Empty text is Telegram's native Thinking placeholder for plain drafts.
      await withTelegramDeadline((deadline) => api.sendMessageDraft(chatId, draftId, "", nativeStop, deadline), signal);
      return { draftFormat: "plain" };
    } catch (error) {
      signal.throwIfAborted();
      if (!draftRejected(error)) return { draftFormat: "plain" };
    }
  }
  const status = await withTelegramDeadline((deadline) => api.sendMessage(
    chatId, thinkingText, { reply_markup: fallbackStopMarkup(draftId) }, deadline,
  ), signal).catch(() => undefined);
  if (status) return { statusMessageId: status.message_id };
}

/** Stream into one native draft or edit one fallback message, never both. */
export class TelegramResponsePresenter {
  private latest = thinkingText;
  private timer: NodeJS.Timeout | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private pending = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly ui: TelegramUI,
    private readonly identity: TelegramMessageIdentity,
    private readonly draftId: number,
    private readonly mode: ProgressMode,
    private readonly signal: AbortSignal,
    private readonly shouldPresent: () => boolean,
  ) {}

  start(): void {
    this.scheduleFlush();
    if (this.mode.draftFormat) {
      // Telegram drafts expire after 30 seconds without an update.
      this.heartbeat = setInterval(() => this.scheduleFlush(), 20_000);
      this.heartbeat.unref?.();
    }
  }

  update(text: string): void {
    this.latest = splitTelegramText(previewText(text))[0] || thinkingText;
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.timer || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pending = this.pending.then(() => this.flush()).catch((error: unknown) => {
        if (!this.signal.aborted) console.warn("Telegram progress update failed:", error instanceof Error ? error.message : error);
      });
    }, 800);
  }

  private async flush(): Promise<void> {
    if (this.stopped || !this.shouldPresent()) return;
    const { chatId } = this.identity;
    const { api } = this.ui.bot;
    const latest = this.latest;
    const mode = this.mode;
    if (mode.statusMessageId !== undefined) {
      await withTelegramDeadline((signal) => api.editMessageText(
        chatId, mode.statusMessageId, latest, { reply_markup: fallbackStopMarkup(this.draftId) }, signal,
      ), this.signal).catch(() => undefined);
      return;
    }
    if (mode.draftFormat === "plain") {
      await withTelegramDeadline((signal) => api.sendMessageDraft(
        chatId, this.draftId, latest === thinkingText ? "" : latest, nativeStop, signal,
      ), this.signal);
      return;
    }
    try {
      await withTelegramDeadline((signal) => api.sendRichMessageDraft(
        chatId, this.draftId, { markdown: latest === thinkingText ? "**Thinking…**" : latest }, nativeStop, signal,
      ), this.signal);
    } catch (error) {
      if (!telegramBadRequest(error, formatRejected)) throw error;
      // A Markdown prefix may be temporarily incomplete while it streams.
      await withTelegramDeadline((signal) => api.sendRichMessageDraft(
        chatId, this.draftId, { blocks: [{ type: "paragraph", text: latest }] }, nativeStop, signal,
      ), this.signal);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    await this.pending;
  }
}
