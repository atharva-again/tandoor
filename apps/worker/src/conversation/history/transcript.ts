import type { ConversationId, EntryId, Tx } from "@earendil-works/pi-durable";
import { arr, int, lit, obj, opt, union, type Static } from "@earendil-works/pi-schema";
import { historyMessage, type HistoryMessage } from "./message.js";

export const entryId = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const offset = int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const limit = opt(int({ minimum: 1, maximum: 20 }));
export const readParameters = union([
  obj({ mode: lit("items"), entries: arr(entryId, { minItems: 1, maxItems: 10 }), around: opt(int({ minimum: 0, maximum: 5 })) }),
  obj({ mode: lit("range"), from: entryId, limit }),
  obj({ mode: lit("tail"), from: opt(entryId), limit }),
  obj({ mode: lit("text"), entry: entryId, offset }),
]);

type ReadParameters = Static<typeof readParameters>;
type Direction = "range" | "tail";
type Continuation = { mode: Direction; from: number; limit: number };
type MessageRange = { rows: HistoryMessage[]; next?: number };
export type ReadPage = MessageRange & { offset?: number; continuations?: Continuation[] };

export async function readPage(tx: Tx, conversationId: ConversationId, args: ReadParameters): Promise<ReadPage> {
  // Count only readable messages toward the requested limit, but bound the total
  // raw work in this Durable transaction even across many tool-heavy neighborhoods.
  let budget = 128;
  async function scan(mode: Direction, from: number, limit: number): Promise<MessageRange> {
    const rows: HistoryMessage[] = [];
    const forward = mode === "range";
    while (from > 0 && budget > 0) {
      const bound = forward ? { minEntryId: from as EntryId } : { maxEntryId: from as EntryId };
      const page = await tx.scanEntries({
        conversationId, ...bound, order: forward ? "ascending" : "descending",
      }, Math.min(budget, 12));
      budget -= page.items.length;
      for (const entry of page.items) {
        if (rows.length === limit) return { rows, next: entry.id };
        const message = historyMessage(entry);
        if (message) rows.push(message);
        from = entry.id + (forward ? 1 : -1);
      }
      if (!page.next) return { rows };
      if (rows.length === limit) break;
    }
    return { rows, ...(from > 0 ? { next: from } : {}) };
  }

  if (args.mode === "range") return scan("range", args.from, args.limit ?? 10);
  if (args.mode === "tail") {
    const from = args.from ?? ((await tx.latestHeadMarker(conversationId))?.head ?? 1) - 1;
    const page = await scan("tail", from, args.limit ?? 10);
    page.rows.reverse();
    return page;
  }
  async function exact(id: number) {
    const entry = id as EntryId;
    const [record] = (await tx.scanEntries({ conversationId, minEntryId: entry, maxEntryId: entry }, 1)).items;
    return record;
  }

  if (args.mode === "text") {
    const entry = await exact(args.entry);
    const message = entry && historyMessage(entry);
    return { rows: message ? [message] : [], offset: args.offset };
  }

  const { around = 0 } = args;
  const found = new Map<EntryId, HistoryMessage>();
  const continuations: Continuation[] = [];
  for (const id of new Set(args.entries)) {
    const entry = await exact(id);
    if (!entry) continue;
    const message = historyMessage(entry);
    if (message) found.set(entry.id, message);
    if (!around) continue;
    for (const mode of ["tail", "range"] as const) {
      const page = await scan(mode, mode === "tail" ? id - 1 : id + 1, around);
      for (const row of page.rows) found.set(row.entry, row);
      if (page.next && page.rows.length < around) {
        continuations.push({ mode, from: page.next, limit: around - page.rows.length });
      }
    }
  }
  return {
    rows: [...found.values()].sort((a, b) => a.entry - b.entry),
    ...(continuations.length ? { continuations } : {}),
  };
}
