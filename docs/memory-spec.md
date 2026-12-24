# Tandoor Memory Specification

**Status:** Phase 1 implements conversation recall. Pi Durable retains original entries; a rebuildable SQLite FTS5 index supports ranked Code Mode search with role and date filters. Direct reads work independently of the index. Personal knowledge extraction, account monitoring, dreaming, proactive behavior and skill learning remain proposals.

## Product Goal

Each user has **one continuous conversation** with Tandoor. Months later, Tandoor should remember what happened, understand what has changed, and use that experience to make better decisions. The user should not have to curate notes or repeat context after compaction.

Memory serves four equally important roles:

- **Personal assistant:** remember preferences, routines, people, plans and commitments.
- **Companion:** understand the user's circumstances, adapt communication and offer informed disagreement.
- **Second brain:** find original information and connect it to related events over time.
- **Self-improving agent:** learn from outcomes, experiment with better approaches and reuse proven workflows.

## Agreed Behaviour

### Initial Learning and Scope

When memory is first enabled, progressively process the user's existing Tandoor conversation and the history of connected accounts authorized for monitoring. Start the same process when a new account is connected. Keep live conversation and new events flowing during this work. An older record processed today must not silently replace a newer correction.

**Remember the user, not the internet.** Retain personal context, decisions and their rationale, experiences and reusable skills. Do not build a separate knowledge base of general research findings. Research already in the transcript remains searchable. For example, remember why the user ruled out vectors, not a permanent comparison of every memory library. Check current sources when the answer depends on changing external facts.

### History and Current Understanding

Keep a complete, searchable conversation history alongside a smaller, evolving understanding of the user. Compaction changes what the model sees, not what the archive retains.

| Information | How Tandoor Should Treat It |
|---|---|
| Explicit statements and corrections | Preserve the user's words and when they said them. |
| Events and relationships | Track who was involved, when something happened and how it changed. |
| Inferred beliefs | Label as hypotheses with confidence, supporting evidence and counterevidence. |
| Preferences and commitments | Distinguish current, superseded, completed and unresolved items. |
| Experience and skills | Preserve outcomes, failed approaches and the conditions under which a procedure worked. |

Keep the time an event occurred separate from the time Tandoor learned about it. When information changes, link the new state to the old one rather than overwriting history. A correction to a mistaken inference is different from a genuine change in preference.

**Give the model evidence, not a fixed source hierarchy.** Preserve who said or did what, source timestamps, confidence and conflicting evidence. The model should reason about which source applies, not automatically trust the newest record or a particular account. An assistant suggestion is not a user decision, and a proposed action is not a completed one. If uncertainty affects the outcome, check the live source or ask for clarification.

For example, if the user loved coffee in January and quit caffeine in June, avoid recommending caffeinated drinks today. If asked about January, recall the original preference. If the user says they *never* liked coffee, mark the earlier interpretation as mistaken rather than inventing a change in June.

### Recall and Adaptation

1. Include a compact current profile and relevant active commitments in the model's context.
2. Automatically surface memories relevant to the current request.
3. Give the agent tools to search the archive, follow evidence and inspect timelines when it needs more detail.

The user can ask what Tandoor remembers, why it believes something and correct it conversationally. Apply explicit corrections immediately, including to dependent conclusions. Do not wait for nightly processing.

Adapt tone, humour, language, priorities, advice and willingness to challenge the user. Learn from actual outcomes rather than merely mirroring preferences. A hypothesis about the user must not override an explicit instruction.

Ask natural follow-up questions when they are relevant to the current conversation. Never initiate a conversation solely to learn more about the user. This does not prevent a timely alert about something that warrants attention.

### Nightly Dreaming

Run once per night per user when there is new activity. Capture important facts and corrections during the day. Do not rely on a message-count threshold to decide whether an event matters.

- Review new turns, connected-account events, task outcomes and feedback alongside relevant older evidence.
- Review recall quality as part of dreaming. Look for missed preferences the user had to repeat, irrelevant memories and misleading recalls. Distinguish an incorrect memory from a correct one surfaced at the wrong time. Adjust the claim or its retrieval cues accordingly.
- Merge duplicates, reconcile contradictions and demote stale or trivial details without erasing history.
- Reinforce recurring patterns, form or revise hypotheses and revisit unresolved questions.
- Identify mistakes, successful procedures, opportunities for experiments and useful follow-ups.
- Update the current profile and skill library. Notify the user only when a finding warrants attention.

Dreaming manages relevance initially; no separate time-decay formula is required. Never count a previous summary, dream or repeated retrieval as independent evidence for its own conclusions.

**Compaction is not dreaming.** Compaction makes the conversation fit the model's context window. Dreaming develops understanding and improves future behaviour. Either can run without the other.

### Proactive Intelligence

Tandoor may proactively learn from connected accounts the user has authorized for monitoring, even outside an assigned task. Process changes incrementally rather than repeatedly reading entire accounts.

Reach out when something merits attention, such as an imminent interview or a deadline at risk. Remember low-priority discoveries silently. Adapt timing, frequency and subject matter based on the user's reactions. Avoid repeating the same alert without a meaningful change.

Distinguish remembered information from live state. Recheck a time-sensitive calendar event before acting on it. Permission to learn or notify does not itself grant permission to send messages, make purchases or modify external accounts.

### Autonomous Skills and Experiments

Tandoor must first become skill-aware: discover available skills, understand when they apply and load relevant instructions before attempting a task. Search a compact catalog of names, descriptions and applicability rather than loading every skill into the prompt.

- Automatically create, revise and retire per-user skills without routine approval. Keep version history and support rollback.
- Learn from successful tasks, failures and user corrections. Distinguish a proposed improvement from one verified by an outcome.
- During downtime, research alternatives and try them in an isolated sandbox using sample data, without affecting real accounts or user data.
- Compare results against the existing approach. Promote improvements only when the evidence supports them.

No explicit background inference budget. Tandoor decides whether work is worthwhile, respects provider limits and yields to interactive work.

## Technical Constraints

- **Complete per-user isolation:** no transfer of personal memories, inferred beliefs, learned behaviours, experiments or generated skills between users.
- **Embedded and local-first:** prefer TypeScript libraries inside the existing worker and persistent per-user storage. Avoid new servers, mandatory cloud accounts and external memory services.
- **No vectors:** no embeddings, vector indexes, semantic vector search or vector database dependencies for memory. Use keyword search, dates, entities, explicit links and agent-directed lookup.
- **Provider independence:** reuse Pi's configured model and credential handling, including supported subscription and API-key flows. Allow separate background model selection. Do not require a particular inference provider or silently switch to paid API usage.
- **Portability:** preserve source records independently of derived summaries. A framework change must not require abandoning the archive.

## Proposed Architecture

**Decision:** Keep Pi Durable's native compaction unchanged. Build Tandoor's personal memory layer independently of compaction, using Pi AI and per-user SQLite. Mastra is a research reference, not a dependency. See [memory-research.md](memory-research.md) for the comparison.

| Component | Responsibility |
|---|---|
| Pi Durable `conversations.sqlite` | Canonical transcript, task execution, context boundaries and compaction placement |
| Tandoor memory processing | Derive facts, beliefs, commitments and lessons from original evidence |
| Per-user SQLite and FTS5 | Maintain current state, evidence links, timeline and rebuildable keyword index |
| Pi AI | Route inference through the worker's existing model registry and credentials |
| Tandoor | Recall policy, dreaming, monitoring, notifications, experiments and skill lifecycle |

Use one stable memory thread for the user's ongoing conversation. Do not design around session resets or cross-thread retrieval. If Markdown views are generated, avoid making them a competing source of truth.

### Compaction Boundary

Leave Pi's automatic and manual compaction paths, thresholds and summary format alone. Do not install a `beforeCompact` hook or maintain a second rolling summary. Memory failures must not block compaction.

Process original conversation entries by stable source ID, not just the messages currently in the model's context. Never ingest Pi's checkpoint summaries as fresh evidence. Corrections, account updates and nightly dreaming must work even on days when Pi never compacts.

### Memory Updates and Recall

Each durable claim should carry a stable ID, source references, origin, recorded time, applicable time range, status and links to superseded or dependent claims. Inferences also need confidence and supporting evidence. Treat extractor output as a proposed update rather than a wholesale replacement of historical records.

Use SQLite FTS5 over the archive and derived notes. Combine keyword matches with relevant people, dates and current status. When wording differs, let the model retry with aliases, paraphrases or terms in another language. Prefer current information for ordinary requests and historical evidence for questions about the past. If evidence remains insufficient, say so rather than guessing.

Recalculate available context when the model changes. Reserve space for instructions, the current task, recent messages and the response before adding optional recall. Trim retrieved excerpts first and keep references available for deeper lookup. Do not discard source records to fit a smaller context window.

### Recovery and Inspection

- Track progress separately for historical imports, live updates and dreaming. Checkpoint completed batches and deduplicate by source ID and revision. Resume interrupted work without replaying notifications or counting the same event twice.
- After a missed night, process activity since the last successful dream when the worker resumes. Do not run a separate dream for every missed night.
- Record which memory IDs were surfaced for each turn, the search or selection reason and any subsequent corrections. Use these traces during dreaming; retrieval alone does not prove that a memory affected the answer.
- Version derived records and extraction rules. Rebuild indexes and regenerate affected records from original evidence while preserving explicit corrections and skill revisions. Do not treat regenerated records as new events.

## Integration Checks

Verify the following in a disposable worker:

- Run memory extraction and dreaming through Pi AI with two model providers, without an extra inference server, embedding calls or duplicate credentials.
- Confirm native automatic and manual compaction still work when memory processing is unavailable. Verify original entries remain searchable after recovery.
- Interrupt and retry memory processing across a worker restart and compaction. Confirm no missing or double-counted evidence.
- Correct a preference and check both the current answer and the historical timeline after multiple compactions and dreams.
- Confirm a one-message day is processed, an inactive night is skipped and a prior inference cannot reinforce itself.
- Interrupt an initial import while a live correction arrives. Resume it and confirm the correction survives, the older evidence remains dated and no alert is duplicated.
- Verify a research conversation preserves the user's decision without turning every finding into durable knowledge or treating assistant advice as user approval.
- Exercise paraphrased and multilingual recall, then switch to a smaller context window. Confirm relevant history remains discoverable without overflowing the prompt.
- Review a missed recall and an irrelevant recall during dreaming. Confirm the next relevant request improves without deleting a true fact or sending an unsolicited personal question.
- Confirm one user's memories and learned skills never appear in another user's worker.
- Compare context size, latency, inference usage and recall quality with personal memory enabled and disabled on the same conversation.

## Open Decisions

- Whether Markdown is an editable input or only a generated view of structured memory.
- What explicit permanent erasure should remove from the transcript, derived memories, indexes and skill history. Ordinary supersession is not deletion.
- Nightly scheduling, connected-account rollout order and sandbox resource limits.

## References

- Pi Durable compaction: https://unpkg.com/@earendil-works/pi-durable@1.7.0/dist/harness/compaction.js
- Pi Durable hooks: https://unpkg.com/@earendil-works/pi-durable@1.7.0/dist/harness/types.d.ts
- Mastra Observational Memory: https://mastra.ai/docs/memory/observational-memory
- Mastra Extractors: https://mastra.ai/blog/introducing-memory-extractors
- OpenClaw dreaming: https://docs.openclaw.ai/concepts/dreaming
- LangMem memory concepts: https://langchain-ai.github.io/langmem/concepts/conceptual_guide/
