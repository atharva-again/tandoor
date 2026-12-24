import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import { historyMessage } from "./message.js";
import type { Query, Reply, Result, Search } from "./search-worker.js";

// Bump for changes to either the schema or the extraction rules in historyMessage.
const VERSION = 1;

export class HistoryIndex {
  private reader: Worker | undefined;
  private readonly pending = new Map<number, { resolve: (value: Result) => void; reject: (error: Error) => void }>();
  private sequence = 0;

  private constructor(private readonly db: DatabaseSync, private readonly path: string) {}

  static open(path: string, previous: string, generation: string) {
    try {
      return HistoryIndex.initialize(path, previous, generation);
    } catch (error) {
      // Only SQLite's CORRUPT and NOTADB prove this disposable file cannot be used.
      // Never erase the index for locks, permission failures, missing FTS5 or a full disk.
      if (!(error instanceof Error && "errcode" in error && typeof error.errcode === "number" &&
        [11, 26].includes(error.errcode & 255))) throw error;
      console.error("Rebuilding corrupt conversation search index:", error);
      for (const suffix of ["-wal", "-shm", "-journal", ""]) rmSync(path + suffix, { force: true });
      return HistoryIndex.initialize(path, "", generation);
    }
  }

  private static initialize(path: string, previous: string, generation: string) {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL");
      const version = db.prepare("PRAGMA user_version").get()!.user_version;
      const schema = db.prepare(`SELECT count(*) AS count FROM sqlite_schema WHERE name IN
        ('messages','cursors','source','message_search','index_message','unindex_message','by_conversation')`).get();
      if (version !== VERSION || schema?.count !== 7 || !previous ||
        db.prepare("SELECT generation FROM source").get()?.generation !== previous) {
        db.exec(`
          BEGIN IMMEDIATE;
          DROP TABLE IF EXISTS message_search;
          DROP TABLE IF EXISTS messages;
          DROP TABLE IF EXISTS cursors;
          DROP TABLE IF EXISTS source;
          CREATE TABLE source (generation TEXT NOT NULL) STRICT;
          INSERT INTO source VALUES ('');
          CREATE TABLE messages (
            entry INTEGER PRIMARY KEY, conversation INTEGER NOT NULL, role TEXT NOT NULL,
            timestamp INTEGER NOT NULL, text TEXT NOT NULL
          ) STRICT;
          CREATE INDEX by_conversation ON messages(conversation, entry);
          CREATE TABLE cursors (conversation INTEGER PRIMARY KEY, through INTEGER NOT NULL) STRICT;
          CREATE VIRTUAL TABLE message_search USING fts5(text, content='messages', content_rowid='entry');
          CREATE TRIGGER index_message AFTER INSERT ON messages BEGIN
            INSERT INTO message_search(rowid, text) VALUES (new.entry, new.text);
          END;
          CREATE TRIGGER unindex_message AFTER DELETE ON messages BEGIN
            INSERT INTO message_search(message_search,rowid,text) VALUES ('delete',old.entry,old.text);
          END;
          PRAGMA user_version=${VERSION};
          COMMIT;
        `);
      }
      db.prepare("UPDATE source SET generation = ?").run(generation);
      return new HistoryIndex(db, path);
    } catch (error) {
      // Closing also rolls back a schema rebuild interrupted by an I/O or FTS error.
      db.close();
      throw error;
    }
  }

  async close() {
    if (this.reader) await this.reader.terminate();
    this.db.close();
  }

  through(id: ConversationId) {
    return Number(this.db.prepare("SELECT through FROM cursors WHERE conversation = ?").get(id)?.through ?? 0);
  }

  private write(change: () => void) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      change();
      this.db.exec("COMMIT");
    } catch (error) {
      // A failed batch must never acknowledge unindexed entries.
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  clear(id: ConversationId) {
    this.write(() => {
      this.db.prepare("DELETE FROM messages WHERE conversation = ?").run(id);
      this.db.prepare("DELETE FROM cursors WHERE conversation = ?").run(id);
    });
  }

  save(id: ConversationId, entries: readonly EntryRecord[]) {
    const insert = this.db.prepare("INSERT INTO messages(entry, conversation, role, timestamp, text) VALUES (?, ?, ?, ?, ?)");
    this.write(() => {
      for (const entry of entries) {
        if (entry.conversationId !== id) continue;
        const message = historyMessage(entry);
        if (message) insert.run(entry.id, id, message.role, message.timestamp, message.text);
      }
      this.db.prepare("INSERT OR REPLACE INTO cursors VALUES (?, ?)").run(id, entries.at(-1)!.id);
    });
  }

  search(query: Search) {
    const reader = this.reader ??= this.openReader();
    const request = ++this.sequence;
    return new Promise<Result>((resolve, reject) => {
      this.pending.set(request, { resolve, reject });
      reader.postMessage({ ...query, request } satisfies Query);
    });
  }

  private openReader() {
    const file = import.meta.url.endsWith(".ts") ? "./search-worker.ts" : "./search-worker.js";
    const reader = new Worker(new URL(file, import.meta.url), { workerData: this.path, execArgv: [] });
    reader.on("message", (reply: Reply) => {
      const call = this.pending.get(reply.request);
      this.pending.delete(reply.request);
      if ("error" in reply) call?.reject(new Error(reply.error));
      else call?.resolve(reply.result);
    });
    let failure: unknown;
    reader.on("error", error => { failure = error; });
    reader.on("exit", () => {
      this.reader = undefined;
      const error = failure instanceof Error ? failure : new Error("History search stopped.");
      for (const call of this.pending.values()) call.reject(error);
      this.pending.clear();
    });
    return reader;
  }
}
