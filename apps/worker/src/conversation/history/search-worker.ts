import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { HistoryMessage } from "./message.js";

export type Search = {
  id: ConversationId; before: number; query: string;
  limit?: number; offset?: number; fromMs?: number; untilMs?: number; role?: HistoryMessage["role"];
};
export type Query = Search & { request: number };
export type Result = {
  hits: { entry: number; role: string; timestamp: number; snippet: string }[];
  more: boolean;
  nextOffset?: number;
  indexedThrough: number;
};
export type Reply = { request: number; result: Result } | { request: number; error: string };

// Broad BM25 queries can rank months of matches. Keep synchronous SQLite off the delivery thread.
const db = new DatabaseSync(workerData, { readOnly: true });
const cursor = db.prepare("SELECT through FROM cursors WHERE conversation = ?");
// Drive ranking from FTS postings, not a scan of every message in the conversation.
// Reverse the join order for snippets: only materialize text for the winning rows.
const search = db.prepare(`
  WITH hits AS MATERIALIZED (
    SELECT entry, bm25(message_search) AS score
    FROM message_search CROSS JOIN messages ON messages.entry = message_search.rowid
    WHERE message_search MATCH $query AND conversation = $id AND message_search.rowid < $before
      AND ($role IS NULL OR role = $role)
      AND ($start IS NULL OR timestamp >= $start) AND ($end IS NULL OR timestamp < $end)
    ORDER BY score, entry DESC LIMIT $limit OFFSET $offset
  )
  SELECT hits.entry, role, timestamp, substr(snippet(message_search, 0, '', '', '…', 24), 1, 300) AS snippet
  FROM hits CROSS JOIN messages USING(entry) CROSS JOIN message_search ON message_search.rowid = hits.entry
  WHERE message_search MATCH $query ORDER BY score, hits.entry DESC
`);

parentPort!.on("message", ({ request, query, id, before, limit = 10, offset = 0, role, fromMs, untilMs }: Query) => {
  let reply: Reply;
  try {
    db.exec("BEGIN");
    const indexedThrough = Number(cursor.get(id)?.through ?? 0);
    const rows = search.all({
      query, id, before, limit: limit + 1, offset, role: role ?? null, start: fromMs ?? null, end: untilMs ?? null,
    });
    db.exec("COMMIT");
    reply = { request, result: {
      hits: rows.slice(0, limit).map(row => ({
        entry: Number(row.entry), role: String(row.role), timestamp: Number(row.timestamp), snippet: String(row.snippet),
      })),
      more: rows.length > limit,
      ...(rows.length > limit ? { nextOffset: offset + limit } : {}),
      indexedThrough,
    } };
  } catch (error) {
    // Invalid MATCH syntax is a request error, not a fatal failure of the shared reader.
    if (db.isTransaction) db.exec("ROLLBACK");
    reply = { request, error: `History search failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  parentPort!.postMessage(reply);
});
