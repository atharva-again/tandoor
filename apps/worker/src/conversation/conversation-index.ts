import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDocFamily, type AgentChange, type Conversation, type ConversationId, type Harness, type Tx } from "@earendil-works/pi-durable";
import { isRecord } from "@tandoor/shared/validation";

export class ConversationIndexError extends Error {
  override name = "ConversationIndexError";
}

const ConversationIndexDoc = defineDocFamily<{ conversationId: ConversationId | null }, null>({
  kind: "tandoor.telegram-conversation-index",
  version: 1,
  family: true,
  scope: "session",
  initial: () => ({ conversationId: null }),
  checkpointWhen: () => false,
});

async function storeMapping(tx: Tx, key: string, id: ConversationId): Promise<void> {
  const mapping = await tx.doc(ConversationIndexDoc, key, null);
  mapping.conversationId = id;
}

function requireId(value: unknown, source: string): ConversationId {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ConversationIndexError(`Invalid conversation ID in ${source}. Expected a positive safe integer.`);
  }
  return value as ConversationId;
}

async function legacyId(dataDir: string, key: string): Promise<ConversationId | undefined> {
  const path = join(dataDir, "conversation-index.json");
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    // Workers created after the migration have no legacy file. Other I/O failures must stop opening.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch (cause) {
    // Invalid persisted JSON needs repair, unlike a transient filesystem failure.
    throw new ConversationIndexError(`Invalid JSON in ${path}. Restore a valid conversation index.`, { cause });
  }
  if (!isRecord(parsed) || !isRecord(parsed.conversations)) {
    throw new ConversationIndexError(`Invalid conversation index in ${path}. Expected a conversations object.`);
  }
  if (!Object.hasOwn(parsed.conversations, key)) return undefined;
  return requireId(parsed.conversations[key], path);
}

export class ConversationIndex {
  constructor(private readonly harness: Harness, private readonly dataDir: string) {}

  async lookup(key: string): Promise<Conversation | undefined> {
    const mapping = await this.harness.snapshot(ConversationIndexDoc, key, BACKGROUND_CONTEXT);
    const id = mapping === undefined
      ? await legacyId(this.dataDir, key)
      : requireId(mapping?.conversationId, "durable conversation index");
    if (id === undefined) return undefined;

    const conversation = await this.harness.conversation(id, BACKGROUND_CONTEXT);
    if (!conversation) throw new ConversationIndexError(`Indexed conversation ${id} was not found. Repair the conversation index before retrying.`);
    if (mapping === undefined) {
      await this.harness.commit((tx) => storeMapping(tx, key, id), BACKGROUND_CONTEXT);
    }
    return conversation;
  }

  create(key: string, agent: AgentChange): Promise<Conversation> {
    return this.harness.createConversation({
      ownership: { kind: "ownerless" },
      agent,
      init: (tx, id) => storeMapping(tx, key, id),
    }, BACKGROUND_CONTEXT);
  }
}
