import type { Api } from "grammy";
import type { InlineKeyboardMarkup } from "grammy/types";
import type { McpSignInService } from "@tandoor/shared/mcp-config";
import type { TelegramMessageIdentity } from "@tandoor/shared/scope";
import { classifyTelegramSendFailure, messageNotEditable, messageNotModified, telegramBadRequest, withTelegramDeadline } from "./send-policy.js";
import type { TelegramUI } from "./ui.js";

export function signInRetryText(title: string) {
  return `${title}\n\nTap Try Again for a fresh link, or ask me to resend it.`;
}

export class SignInMessageNotConfirmed extends Error {}

/** Update a status message in place when requested. Don't send on an ambiguous edit failure. */
export async function publishSignInMessage(
  api: Api, chatId: number, messageId: number | undefined, text: string, replyMarkup: InlineKeyboardMarkup,
): Promise<number> {
  const options = { reply_markup: replyMarkup, link_preview_options: { is_disabled: true } };
  if (messageId !== undefined) {
    try {
      await withTelegramDeadline((signal) => api.editMessageText(chatId, messageId, text, options, signal));
      return messageId;
    } catch (error) {
      if (telegramBadRequest(error, messageNotModified)) return messageId;
      if (!telegramBadRequest(error, messageNotEditable)) throw error;
    }
  }
  try {
    return (await withTelegramDeadline((signal) => api.sendMessage(chatId, text, options, signal))).message_id;
  } catch (error) {
    if (classifyTelegramSendFailure(error).kind === "unconfirmed") {
      throw new SignInMessageNotConfirmed("Delivery of the sign-in message could not be confirmed.", { cause: error });
    }
    throw error;
  }
}

export async function retireSignInMessage(
  api: Api, chatId: number, messageId: number | undefined, text: string,
): Promise<void> {
  if (messageId === undefined) return;
  try {
    await withTelegramDeadline((signal) => api.editMessageText(chatId, messageId, text, {
      reply_markup: { inline_keyboard: [] },
    }, signal));
  } catch {
    // The replacement is already live. If we can't update the text, still try removing the stale button.
    await withTelegramDeadline((signal) => api.editMessageReplyMarkup(chatId, messageId, {
      reply_markup: { inline_keyboard: [] },
    }, signal)).catch(() => undefined);
  }
}

/** Report a sign-in result as a new message, then delete the sign-in message it replaces. */
export async function replaceSignInMessage(
  api: Api, chatId: number, messageId: number | undefined, text: string,
): Promise<void> {
  try {
    await publishSignInMessage(api, chatId, undefined, text, { inline_keyboard: [] });
  } catch {
    // The new message may not have arrived, so show the result on the old one instead of deleting it.
    await retireSignInMessage(api, chatId, messageId, text);
    return;
  }
  if (messageId === undefined) return;
  await withTelegramDeadline((signal) => api.deleteMessage(chatId, messageId, signal))
    .catch(() => retireSignInMessage(api, chatId, messageId, text));
}

type OAuthRetryProvider = "google" | McpSignInService;

type Retry = {
  provider: OAuthRetryProvider;
  identity: TelegramMessageIdentity;
  at: number;
  messageId?: number;
  ready?: Promise<void>;
  resume: () => Promise<"sent" | "email_requested" | "connected" | "not_sent">;
};

/** OAuth retries share presentation and dispatch; each provider still starts its own fresh flow. */
export class TelegramSignInRecovery {
  private readonly offers = new Map<string, Retry>();

  constructor(private readonly ui: TelegramUI) {}

  forget(owner: number, provider: OAuthRetryProvider): void { this.offers.delete(`${owner}:${provider}`); }

  async show(identity: TelegramMessageIdentity, provider: OAuthRetryProvider, messageId: number | undefined,
    title: string, resume: Retry["resume"],
  ): Promise<void> {
    const key = `${identity.senderId}:${provider}`;
    this.offers.delete(key);
    if (this.offers.size >= 200) this.offers.delete(this.offers.keys().next().value!);
    const retry: Retry = { provider, identity, at: Date.now(), ...(messageId !== undefined ? { messageId } : {}), resume };
    this.offers.set(key, retry);
    const button = this.ui.pickerButton("Try Again", async (actor, clickedMessageId) => {
      if (actor.senderId !== identity.senderId || actor.chatId !== identity.chatId ||
          (retry.messageId !== undefined && clickedMessageId !== retry.messageId)) {
        throw new Error("This sign-in button is no longer active.");
      }
      const outcome = await this.use(key, retry);
      if (outcome === "not_sent") throw new Error("I couldn’t send a new sign-in message. Tap Try Again in a moment.");
      if (outcome === "not_found") throw new Error("Check the latest sign-in message in this chat.");
    });
    retry.ready = publishSignInMessage(this.ui.bot.api, identity.chatId, messageId, signInRetryText(title), {
        inline_keyboard: [[button]],
      }).then((id) => { retry.messageId = id; }, () => {
      // The typed retry still works if the original message could not be edited.
      });
    await retry.ready;
  }

  retryTargets(owner: number): OAuthRetryProvider[] {
    return [...this.offers.values()].filter((retry) => retry.identity.senderId === owner && this.valid(retry))
      .map(({ provider }) => provider);
  }

  async retry(owner: number, provider: OAuthRetryProvider) {
    const key = `${owner}:${provider}`;
    const retry = this.offers.get(key);
    return retry ? this.use(key, retry) : "not_found" as const;
  }

  private valid(retry: Retry) { return Date.now() - retry.at < 86_400_000; }

  private async use(key: string, retry: Retry): Promise<"presented" | "not_sent" | "not_found"> {
    await retry.ready;
    if (this.offers.get(key) !== retry || !this.valid(retry)) return "not_found";
    this.offers.delete(key);
    try {
      const outcome = await retry.resume();
      if (outcome === "not_sent") {
        if (!this.offers.has(key)) this.offers.set(key, retry);
        return "not_sent";
      }
      if (outcome === "connected") {
        void replaceSignInMessage(this.ui.bot.api, retry.identity.chatId, retry.messageId,
          "You’re already connected. No new sign-in is needed.");
        return "presented";
      }
      const retirementText = {
        email_requested: "This sign-in attempt timed out. Follow the message below to send your account email address.",
        sent: "This sign-in attempt timed out. I sent a new sign-in link below. Use that one.",
      }[outcome];
      void retireSignInMessage(this.ui.bot.api, retry.identity.chatId, retry.messageId, retirementText);
      return "presented";
    } catch (error) {
      if (!(error instanceof SignInMessageNotConfirmed) && !this.offers.has(key)) this.offers.set(key, retry);
      throw error;
    }
  }
}
