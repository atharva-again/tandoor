import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDocFamily, type Conversation, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import { FIXED_THINKING_LEVEL } from "@tandoor/shared/config";
import type { WorkerConfig } from "../config.js";

const TELEGRAM_AGENT_INSTRUCTIONS = [
  "Tandoor Telegram delivery rules:",
  "When the user asks you to send a file or image from this conversation's workspace to Telegram, include MEDIA:<path> in your final response for each file.",
  "Paths may be relative to the workspace or absolute paths inside it; use quoted paths when they contain spaces.",
  "Only files inside the Tandoor workspace can be attached. Do not claim a file was sent unless you included its MEDIA marker.",
  "The Telegram adapter removes each marker from the visible reply and sends the referenced file.",
].join(" ");
const WRITING_INSTRUCTION = "Do not use em dashes";
const LEGACY_PROACTIVITY_INSTRUCTION = [
  "Answer the user's request completely. Then identify the single next action that would most advance their goal.",
  "When a tap can start a useful next step with no setup question, attach a button for it and a decline.",
  "For that offer, the quick-reply tool is required: give one action that needs no more information and one decline.",
  "For an eligible offer, call offer_reply_choices before writing your final reply; do not offer the same action in text alone.",
  "Use exactly two distinct labels, both at most 24 characters: a short action verb plus its object, and 'Not now'.",
  "For no eligible offer, simply answer.",
  "Before finishing, make this decision explicitly: if there is an obvious worthwhile activity you can start with the user right now, offer it through the tool.",
  "Do not omit an eligible offer just because your main answer is complete.",
  "If there is no such activity or the user opted out, stop.",
].join(" ");
const LEGACY_SINGLE_FOLLOW_UP_INSTRUCTION = [
  "Answer the user's request completely. Offer a follow-up only if it would clearly help the user.",
  "If a single tap can start that follow-up without a setup question, use offer_reply_choices with one short action label.",
  "Do not add a decline button such as 'Not now'; the user can ignore the offer.",
  "If there is no clearly useful follow-up or the user opted out, simply answer.",
].join(" ");
const PROACTIVITY_INSTRUCTION = [
  "Answer the user's request completely. Offer a follow-up only if it would clearly help the user.",
  "If a single tap can start that follow-up without a setup question, include a reply button with one short action label in your attach_buttons call.",
  "When attaching both links and replies, include all buttons in one call. Do not add a decline button such as 'Not now'.",
  "If there is no clearly useful follow-up or the user opted out, do not add a follow-up button.",
].join(" ");

interface ConversationIndex {
  conversations: Record<string, number>;
}

const ConversationIndexDoc = defineDocFamily<{ conversationId: number | null }, null>({
  kind: "tandoor.telegram-conversation-index",
  version: 1,
  family: true,
  scope: "session",
  initial: () => ({ conversationId: null }),
  checkpointWhen: () => false,
});

export class Conversations {
  private readonly conversations = new Map<string, Conversation>();
  private readonly opening = new Map<string, Promise<Conversation>>();
  private indexQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly harness: Harness,
    private readonly config: Pick<WorkerConfig, "dataDir" | "modelProvider" | "modelId">,
    private readonly workspace: string,
  ) {}

  async get(key: string): Promise<Conversation> {
    const existing = this.conversations.get(key);
    if (existing) return existing;
    const pending = this.opening.get(key);
    if (pending) return pending;

    const opening = this.openConversation(key);
    this.opening.set(key, opening);
    try {
      const conversation = await opening;
      this.conversations.set(key, conversation);
      return conversation;
    } finally {
      this.opening.delete(key);
    }
  }

  private async openConversation(key: string): Promise<Conversation> {
    const previous = this.indexQueue;
    let release!: () => void;
    this.indexQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await this.openConversationUnderLock(key);
    } finally {
      release();
    }
  }

  private async openConversationUnderLock(key: string): Promise<Conversation> {
    const mapping = await this.harness.snapshot(ConversationIndexDoc, key, BACKGROUND_CONTEXT);
    const legacyIndex = mapping?.conversationId == null
      ? await this.readIndex(join(this.config.dataDir, "conversation-index.json"))
      : undefined;
    const knownId = (mapping?.conversationId ?? legacyIndex?.conversations[key]) as ConversationId | undefined;
    if (knownId !== undefined) {
      const existing = await this.harness.conversation(knownId, BACKGROUND_CONTEXT);
      if (existing) {
        if (mapping?.conversationId == null) {
          await this.harness.commit(async (tx) => {
            (await tx.doc(ConversationIndexDoc, key, null)).conversationId = knownId;
          }, BACKGROUND_CONTEXT);
        }
        const agent = await existing.agent(BACKGROUND_CONTEXT);
        const paragraphs = (agent.instructions ?? "")
          .split("\n\n")
          .filter((instruction) =>
            !instruction.startsWith("Tandoor Codex image generation:") &&
            !instruction.startsWith("Tandoor Google Workspace access:") &&
            !instruction.startsWith("Tandoor proactive follow-ups:") &&
            instruction !== LEGACY_PROACTIVITY_INSTRUCTION &&
            instruction !== LEGACY_SINGLE_FOLLOW_UP_INSTRUCTION &&
            instruction !== "Be proactive"
          );
        const currentInstructions = paragraphs.join("\n\n");
        const instructions = [
          currentInstructions,
          currentInstructions.includes("Tandoor Telegram delivery rules:") ? "" : TELEGRAM_AGENT_INSTRUCTIONS,
          paragraphs.includes(WRITING_INSTRUCTION) ? "" : WRITING_INSTRUCTION,
          paragraphs.includes(PROACTIVITY_INSTRUCTION) ? "" : PROACTIVITY_INSTRUCTION,
        ].filter(Boolean).join("\n\n");
        const modelNeedsUpdate =
          agent.model?.provider !== this.config.modelProvider ||
          agent.model?.modelId !== this.config.modelId;
        if (
          instructions !== agent.instructions ||
          modelNeedsUpdate ||
          agent.thinkingLevel !== FIXED_THINKING_LEVEL
        ) {
          await existing.configure(
            {
              instructions,
              ...(modelNeedsUpdate
                ? { model: { provider: this.config.modelProvider, modelId: this.config.modelId } }
                : {}),
              ...(agent.thinkingLevel !== FIXED_THINKING_LEVEL
                ? { thinkingLevel: FIXED_THINKING_LEVEL }
                : {}),
            },
            BACKGROUND_CONTEXT,
          );
        }
        return existing;
      }
    }

    const conversation = await this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        init: async (tx, conversationId) => {
          (await tx.doc(ConversationIndexDoc, key, null)).conversationId = conversationId;
        },
        agent: {
          model: { provider: this.config.modelProvider, modelId: this.config.modelId },
          thinkingLevel: FIXED_THINKING_LEVEL,
          cwd: this.workspace,
          instructions: [TELEGRAM_AGENT_INSTRUCTIONS, WRITING_INSTRUCTION, PROACTIVITY_INSTRUCTION].join("\n\n"),
        },
      },
      BACKGROUND_CONTEXT,
    );
    return conversation;
  }

  private async readIndex(path: string): Promise<ConversationIndex> {
    try {
      const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "conversations" in parsed &&
        typeof parsed.conversations === "object" &&
        parsed.conversations !== null
      ) {
        return { conversations: parsed.conversations as Record<string, number> };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return { conversations: {} };
  }

}
