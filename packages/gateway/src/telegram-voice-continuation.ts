import type { Context } from "@earendil-works/chord/context";
import { defineDocFamily, defineTask, type ConversationId, type DocumentReader, type Tx } from "@earendil-works/pi-durable";

const REPLY_RETENTION_MS = 7 * 24 * 60 * 60_000;

type Continuation = { actorId: string; text: string; expiresAt: number; acceptedCallbacks: string[] };
const VoiceContinuation = defineDocFamily<{ reply: Continuation | null }, null>({
  kind: "tandoor.telegram-voice-continuation",
  version: 1,
  family: true,
  scope: "session",
  initial: () => ({ reply: null }),
  // A tap appends a small receipt without checkpointing the full reply again.
  checkpointWhen: () => false,
});

function activeReply(reply: Readonly<Continuation> | null | undefined, actorId: string, now: number) {
  return reply?.actorId === actorId && reply.expiresAt > now ? reply : undefined;
}

export async function readVoiceContinuation(
  reader: DocumentReader, token: string, actorId: string, now: number, context: Context,
) {
  return activeReply((await reader.snapshot(VoiceContinuation, token, context))?.reply, actorId, now);
}

export class VoiceReplyExpired extends Error {}

export async function claimVoiceCallback(tx: Tx, token: string, actorId: string, callbackId: string, now: number) {
  const reply = activeReply((await tx.doc(VoiceContinuation, token, null)).reply, actorId, now);
  if (!reply) throw new VoiceReplyExpired(); // Roll back rather than creating a document for an expired token.
  if (reply.acceptedCallbacks.includes(callbackId)) return false;
  reply.acceptedCallbacks.push(callbackId);
  return true;
}

export async function publishVoiceContinuation(
  tx: Tx, token: string, actorId: string, text: string, now: number, conversationId: ConversationId,
): Promise<void> {
  const record = await tx.doc(VoiceContinuation, token, null);
  if (record.reply) return; // Retries reuse the same button and expiry.
  const expiresAt = now + REPLY_RETENTION_MS;
  record.reply = { actorId, text, expiresAt, acceptedCallbacks: [] };
  await tx.createTask(expireVoiceReplyText, { token, expiresAt }, {
    conversationId, ownership: { kind: "conversation" }, background: true,
  });
}

export function discardVoiceContinuation(tx: Tx, token: string): Promise<void> {
  return tx.retireDoc(VoiceContinuation, token);
}

export const expireVoiceReplyText = defineTask<{ token: string; expiresAt: number }, { phase: "expire" }, null>({
  name: "tandoor.telegram-voice-reply-expiry",
  version: 1,
  initial: () => ({ phase: "expire" }),
  phases: {
    expire: async ({ input, state }, runtime, context) => {
      if (runtime.now() < input.expiresAt) {
        await runtime.sleepUntil(input.expiresAt, state.checkpoint, context);
        return;
      }
      await runtime.commit(async (tx) => {
        await discardVoiceContinuation(tx, input.token);
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, context);
    },
  },
  abort: async ({ input }, runtime, context) => {
    await runtime.commit(async (tx) => {
      await discardVoiceContinuation(tx, input.token);
      return { status: "terminal", outcome: { status: "aborted" } };
    }, context);
  },
});

export const voiceReadMorePattern = /^vr:([a-f0-9]{16})$/;
export function voiceReadMoreCallback(token: string): string { return `vr:${token}`; }
