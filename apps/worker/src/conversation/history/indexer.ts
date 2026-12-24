import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  defineDoc, type CommitObservation, type ConversationId, type Cursor, type EntryId, type Harness,
} from "@earendil-works/pi-durable";
import { HistoryIndex } from "./index.js";
import type { Search } from "./search-worker.js";

// Rotate once per worker lifetime. Restoring either file from a different lifetime
// invalidates the projection even when two transcripts have overlapping entry IDs.
const Generation = defineDoc<{ value: string }>({
  kind: "tandoor.history-generation", version: 1, scope: "session",
  initial: () => ({ value: "" }), checkpointWhen: () => false,
});

type Job = ConversationId | "discover";

export class HistoryIndexer {
  private index?: HistoryIndex;
  private observer?: CommitObservation;
  private readonly ready = new Set<ConversationId>();
  private readonly jobs = new Map<Job, Promise<void>>();
  private readonly dirty = new Set<Job>();
  private readonly stop = new AbortController();
  private readonly generation = randomUUID();
  private previous: string | undefined;

  constructor(private readonly path: string) {}

  start(harness: Harness) {
    this.observer = harness.observeCommits({
      advance: ({ changes }) => {
        for (const change of changes) {
          if (change.type === "entry" && this.index) this.schedule(harness, change.value.conversationId);
        }
      },
      end() {},
    });
    this.schedule(harness, "discover");
  }

  search(query: Search) {
    if (!this.index || !this.ready.has(query.id)) {
      throw new Error("History search is unavailable or initializing. Use history__read to read the original conversation.");
    }
    return this.index.search(query);
  }

  private schedule(harness: Harness, job: Job) {
    if (this.stop.signal.aborted) return;
    this.dirty.add(job);
    if (!this.jobs.has(job)) this.jobs.set(job, this.run(harness, job));
  }

  private async run(harness: Harness, job: Job) {
    const { signal } = this.stop;
    let delay = 0;
    while (this.dirty.has(job) && !signal.aborted) {
      try {
        // Leave the commit observer before touching Durable and yield between backfill pages.
        await wait(delay, undefined, { signal, ref: false });
        this.dirty.delete(job);
        if (job === "discover") await this.discover(harness);
        else await this.scan(harness, job);
        delay = 0;
      } catch (error) {
        // Shutdown cancels waits. Otherwise retry this job alone from its last atomic cursor.
        if (signal.aborted) break;
        this.dirty.add(job);
        delay = Math.min(60_000, Math.max(1000, delay * 2));
        console.error(`History ${job} failed; retrying in ${delay}ms:`, error);
      }
    }
    this.jobs.delete(job);
  }

  private async discover(harness: Harness) {
    if (!this.index) {
      this.previous ??= await harness.commit(async tx => {
        const doc = await tx.doc(Generation);
        const old = doc.value;
        doc.value = this.generation;
        return old;
      }, BACKGROUND_CONTEXT);
      this.index = HistoryIndex.open(this.path, this.previous, this.generation);
    }
    let cursor: Cursor | undefined;
    do {
      const page = await harness.commit(tx => tx.scanConversations({}, 32, cursor), BACKGROUND_CONTEXT);
      for (const conversation of page.items) this.schedule(harness, conversation.id);
      cursor = page.next;
    } while (cursor && !this.stop.signal.aborted);
  }

  private async scan(harness: Harness, id: ConversationId) {
    const index = this.index!;
    const conversation = await harness.conversation(id, BACKGROUND_CONTEXT);
    if (!conversation) throw new Error(`Missing conversation ${id}`);
    if (!this.ready.has(id)) {
      const through = index.through(id) as EntryId;
      if (through) {
        const anchor = await conversation.entries({ minEntryId: through, maxEntryId: through }, 1, undefined, BACKGROUND_CONTEXT);
        if (!anchor.items.length) index.clear(id);
      }
      this.ready.add(id);
    }
    const minEntryId = (index.through(id) + 1) as EntryId;
    const page = await conversation.entries({ minEntryId, order: "ascending" }, 32, undefined, BACKGROUND_CONTEXT);
    if (page.items.length) index.save(id, page.items);
    if (page.next) this.dirty.add(id);
  }

  async close() {
    this.stop.abort();
    this.observer?.detach();
    await Promise.all(this.jobs.values());
    await this.index?.close();
  }
}
