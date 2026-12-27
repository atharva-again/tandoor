import { HttpError } from "grammy";
import { previewText, splitTelegramText } from "./message-formatting.js";
import type { TelegramUI } from "./ui.js";
import { withTelegramDeadline } from "./send-policy.js";

export type UpdateCommandDraft = (text: string) => Promise<void>;

export async function startCommandDraft(
  ui: TelegramUI, chatId: number, draftId: number,
): Promise<UpdateCommandDraft> {
  const update: UpdateCommandDraft = async (text) => {
    // A failed preview must not block the account operation or its permanent result.
    await withTelegramDeadline(
      (signal) => ui.bot.api.sendMessageDraft(chatId, draftId, text, {}, signal), undefined, 3_000,
    ).catch(() => undefined);
  };
  await update("");
  return update;
}

export function startTyping(ui: TelegramUI, chatId: number): () => void {
  const controller = new AbortController();
  const send = () => {
    if (controller.signal.aborted) return;
    // Typing is cosmetic. A failed action must never delay or retry the reply.
    void withTelegramDeadline(
      (deadline) => ui.bot.api.sendChatAction(chatId, "typing", {}, deadline), controller.signal, 3_000,
    ).catch(() => undefined);
  };
  send();
  const timer = setInterval(send, 4_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    controller.abort();
  };
}

export class TelegramResponsePresenter {
  private latest = "";
  private timer?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private stopTyping?: () => void;
  private pending = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly ui: TelegramUI,
    private readonly chatId: number,
    private readonly draftId: number,
    private readonly signal: AbortSignal,
    private readonly shouldPresent: () => Promise<boolean>,
  ) {}

  start(): void {
    this.stopTyping = startTyping(this.ui, this.chatId);
    this.sendDraft(true);
    this.heartbeat = setInterval(() => this.sendDraft(), 20_000);
    this.heartbeat.unref();
  }

  update(text: string): void {
    const preview = splitTelegramText(previewText(text))[0];
    if (!preview || this.stopped) return;
    const first = !this.latest;
    this.latest = preview;
    if (first) {
      this.stopTyping?.();
      delete this.stopTyping;
      return this.sendDraft();
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      delete this.timer;
      this.sendDraft();
    }, 800);
  }

  private sendDraft(initial = false): void {
    this.pending = this.pending.then(async () => {
      if (this.stopped || !await this.shouldPresent()) return;
      const { api } = this.ui.bot;
      const text = this.latest;
      // Empty text requests Telegram's native animation, not a literal ellipsis.
      await withTelegramDeadline((signal) => text
        ? api.sendRichMessageDraft(this.chatId, this.draftId,
          { blocks: [{ type: "paragraph", text }] }, { can_stop: true }, signal)
        : api.sendMessageDraft(this.chatId, this.draftId, "", { can_stop: true }, signal),
      this.signal, 3_000);
    }).catch((error: unknown) => {
      // A failed preview must not prevent delivery of the final reply.
      if (this.signal.aborted || this.stopped) return;
      if (error instanceof HttpError) {
        const cause = error.error;
        // Fetch error messages may contain the bot token. Log only the error name and code.
        console.warn("Telegram draft network failure:", cause instanceof Error ? cause.name : "unknown",
          cause instanceof Error && "code" in cause ? cause.code : "");
        if (initial && !this.latest) this.sendDraft();
      } else {
        console.warn("Telegram draft failed:", error instanceof Error ? error.message : error);
      }
    });
  }

  async stop(finalText?: string): Promise<void> {
    // Short replies can complete without a single streaming update.
    if (!this.latest && finalText) this.update(finalText);
    this.stopped = !this.latest || !finalText;
    this.stopTyping?.();
    clearTimeout(this.timer);
    clearInterval(this.heartbeat);
    await this.pending;
    this.stopped = true;
  }
}
