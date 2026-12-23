import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { FIXED_THINKING_LEVEL } from "@tandoor/shared/config";
import type { WorkerConfig } from "../config.js";
import { ConversationIndex } from "./conversation-index.js";
import { conversationInstructions } from "./instructions.js";

export class Conversations {
  private readonly conversations = new Map<string, Promise<Conversation>>();
  private readonly index: ConversationIndex;

  constructor(
    harness: Harness,
    private readonly config: Pick<WorkerConfig, "dataDir" | "modelProvider" | "modelId">,
    private readonly workspace: string,
  ) {
    this.index = new ConversationIndex(harness, config.dataDir);
  }

  get(key: string): Promise<Conversation> {
    const existing = this.conversations.get(key);
    if (existing) return existing;

    // Share one open per key. Failed lookups must be retryable after index repair.
    const opening = this.openConversation(key).catch((error: unknown) => {
      this.conversations.delete(key);
      throw error;
    });
    this.conversations.set(key, opening);
    return opening;
  }

  private async openConversation(key: string): Promise<Conversation> {
    const model = { provider: this.config.modelProvider, modelId: this.config.modelId };
    const conversation = await this.index.lookup(key);
    if (!conversation) {
      return this.index.create(key, {
        model,
        thinkingLevel: FIXED_THINKING_LEVEL,
        cwd: this.workspace,
        instructions: conversationInstructions(),
      });
    }

    const agent = await conversation.agent(BACKGROUND_CONTEXT);
    const instructions = conversationInstructions(agent.instructions);
    const modelChanged = agent.model?.provider !== model.provider || agent.model?.modelId !== model.modelId;
    const thinkingChanged = agent.thinkingLevel !== FIXED_THINKING_LEVEL;
    if (instructions !== agent.instructions || modelChanged || thinkingChanged) {
      await conversation.configure({
        instructions,
        ...(modelChanged ? { model } : {}),
        ...(thinkingChanged ? { thinkingLevel: FIXED_THINKING_LEVEL } : {}),
      }, BACKGROUND_CONTEXT);
    }
    return conversation;
  }
}
