import { defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import type { TelegramMessageIdentity } from "../../shared/src/scope.js";
import type { InlineKeyboardMarkup } from "./telegram-base.js";

const ttlMs = 24 * 60 * 60_000;
export const replyChoiceCallback = /^td-reply:([a-f0-9]{24}):([0-3])$/;

export type ReplyChoiceOffer = { token: string; choices: string[] };
type ActiveOffer = ReplyChoiceOffer & { chatId: number; senderId: number; question: string; expiresAt: number };

const ActiveReplyChoices = defineDocFamily<{ offer: ActiveOffer | null }, null>({
  kind: "tandoor.telegram-reply-choices", version: 1, family: true, scope: "session",
  initial: () => ({ offer: null }), checkpointWhen: () => true,
});

export async function saveReplyChoices(
  tx: Tx, key: string, identity: TelegramMessageIdentity, offer: ReplyChoiceOffer, text: string, now: number,
) {
  (await tx.doc(ActiveReplyChoices, key, null)).offer = {
    ...offer, chatId: identity.chatId, senderId: identity.senderId,
    question: text.slice(-1200), expiresAt: now + ttlMs,
  };
}

export async function clearReplyChoices(tx: Tx, key: string) {
  const state = await tx.doc(ActiveReplyChoices, key, null);
  if (state.offer) state.offer = null;
}

export async function takeReplyChoice(
  tx: Tx, key: string, identity: TelegramMessageIdentity, token: string, index: number, now: number,
) {
  const state = await tx.doc(ActiveReplyChoices, key, null);
  const offer = state.offer;
  if (!offer || offer.token !== token || offer.chatId !== identity.chatId || offer.senderId !== identity.senderId) return;
  const choice = offer.choices[index];
  if (!choice) return;
  state.offer = null;
  if (now >= offer.expiresAt) return;
  return `${choice}\n\n(Selected in reply to this message from Tandoor: ${JSON.stringify(offer.question)})`;
}

export function replyChoiceMarkup(offer: ReplyChoiceOffer, existing?: InlineKeyboardMarkup): InlineKeyboardMarkup {
  const rows = offer.choices.map((text, index) => [{ text, callback_data: `td-reply:${offer.token}:${index}` }]);
  return { inline_keyboard: [...rows, ...(existing?.inline_keyboard ?? [])] };
}
