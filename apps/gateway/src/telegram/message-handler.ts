import { browserEventTask } from "@tandoor/shared/browser-contract";
import type { Context } from "grammy";
import type { TelegramAttachment } from "@tandoor/protocol";
import { conversationKey } from "@tandoor/shared/scope";
import {
  callbackIdentity, mediaDescription, messageText, parseCommand, senderName, telegramAttachmentRef, telegramAttachments, telegramIdentity,
} from "./base.js";
import type { TelegramUI } from "./ui.js";
import type { TelegramGoogleAuth } from "./google-auth.js";
import type { TelegramCommands } from "./commands.js";
import type { TelegramInbox } from "./inbox.js";
import { TelegramReceiptWriteFailed } from "./receipt.js";
import { replyChoiceCallback } from "./reply-choices.js";
import { withTelegramDeadline } from "./send-policy.js";

/** Decode transport input, route commands, then await durable admission. No execution queue lives here. */
export class TelegramMessageHandler {
  constructor(private readonly options: {
    ui: TelegramUI;
    token: string;
    google: TelegramGoogleAuth;
    commands: TelegramCommands;
    inbox: TelegramInbox;
  }) {}

  handleBrowserHandoff(owner: string, id: string, text: string): Promise<void> {
    return this.acceptEvent(owner, browserEventTask(owner, id), "Tandoor Browser", text);
  }

  /** Continue the request that was waiting for this sign-in, without the user having to ask again. */
  handleIntegrationConnected(owner: string, id: string, text: string): Promise<void> {
    return this.acceptEvent(owner, `telegram:${owner}:connected:${id}`, "Tandoor Sign-In", text);
  }

  private async acceptEvent(owner: string, requestId: string, senderName: string, text: string): Promise<void> {
    const { ui, inbox } = this.options;
    const identity = { chatId: Number(owner), senderId: Number(owner), chatType: "private" as const };
    if (!ui.isAllowed(identity)) return;
    await inbox.accept({
      conversationKey: conversationKey(identity), requestId,
      text, attachments: [], senderId: owner, senderName, chatId: owner,
      channel: "telegram", timestampMs: Date.now(),
    }, identity);
  }

  async handleReplyChoice(ctx: Context): Promise<void> {
    const query = ctx.callbackQuery;
    const callback = callbackIdentity(ctx);
    const match = replyChoiceCallback.exec(query?.data ?? "");
    if (!query || !match || !callback || !this.options.ui.isAllowed(callback.identity)) {
      await withTelegramDeadline((signal) => ctx.answerCallbackQuery({}, signal)).catch(() => undefined);
      return;
    }
    const { identity, messageId } = callback;
    let accepted: boolean;
    try {
      accepted = await this.options.inbox.acceptChoice(identity, senderName(ctx), query.id, match[1]!, Number(match[2]));
    } catch (error) {
      throw new TelegramReceiptWriteFailed("Could not durably accept the Telegram reply choice.", { cause: error });
    }
    const message = query.message;
    const rows = message && "reply_markup" in message ? message.reply_markup?.inline_keyboard : undefined;
    await Promise.all([
      withTelegramDeadline((signal) => ctx.answerCallbackQuery(
        accepted ? {} : { text: "These choices are no longer active. You can still type a reply." }, signal,
      )).catch(() => undefined),
      rows && withTelegramDeadline((signal) => ctx.api.editMessageReplyMarkup(identity.chatId, messageId, {
        reply_markup: {
          inline_keyboard: rows.map((row) => row.filter((button) =>
            !("callback_data" in button && replyChoiceCallback.test(button.callback_data)),
          )).filter((row) => row.length > 0),
        },
      }, signal)).catch(() => undefined),
    ]);
  }

  async handleMessageUpdate(ctx: Context): Promise<void> {
    const { ui, google, inbox, commands } = this.options;
    const identity = telegramIdentity(ctx);
    if (!identity || !ctx.message || !ctx.from || !ui.isAllowed(identity)) return;
    if ("forum_topic_created" in ctx.message) return;
    if (await google.handleGoogleLoginReply(ctx, identity)) return;
    const rawText = messageText(ctx);
    const name = senderName(ctx);
    if ("media_group_id" in ctx.message && ctx.message.media_group_id) {
      const attachment = telegramAttachmentRef(ctx);
      try {
        await inbox.acceptAlbumItem(ctx.message.media_group_id, {
          messageId: ctx.message.message_id, timestampMs: ctx.message.date * 1_000,
          caption: rawText, description: mediaDescription(ctx), ...(attachment ? { attachment } : {}),
        }, identity, name);
      } catch (error) {
        throw new TelegramReceiptWriteFailed("Could not durably accept the Telegram album item.", { cause: error });
      }
      return;
    }
    const voiceNote = "voice" in ctx.message && Boolean(ctx.message.voice);
    let attachments: TelegramAttachment[] = [];
    let notice = "";
    try { attachments = await telegramAttachments(ctx, this.options.token); }
    catch (error) { notice = `Attachment unavailable: ${error instanceof Error ? error.message : "download failed."}`; }
    const command = !attachments.length && !notice ? parseCommand(rawText, ui.bot.botInfo.username) : undefined;
    if (command && await commands.handle(ctx, identity, command)) return;
    try {
      await inbox.accept({
        channel: "telegram",
        requestId: `telegram:${identity.chatId}:${ctx.message.message_id}`,
        conversationKey: conversationKey(identity),
        text: [rawText, notice].filter(Boolean).join("\n") || (!attachments.length ? `[Sent a ${mediaDescription(ctx)} Telegram message.]` : ""),
        attachments, senderId: String(identity.senderId), senderName: name,
        chatId: String(identity.chatId),
        timestampMs: ctx.message.date * 1000,
      }, identity, voiceNote);
    } catch (error) {
      // The poller must not acknowledge an update whose local receipt was not confirmed.
      throw new TelegramReceiptWriteFailed("Could not durably accept the Telegram message.", { cause: error });
    }
  }
}
