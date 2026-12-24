# Tandoor Memory Research

**Implementation status:** Only conversation recall is implemented: native Pi Durable history and a derived SQLite FTS5 search index. The learning and consolidation approaches below are research, not active background jobs.

**Decision · December 23, 2026:** Keep Pi Durable's native compaction unchanged. Build personal memory separately. The alternatives and spike results below are retained as research, not planned integrations.

## Recommendation

Start with **Pi Durable's existing compaction plus a small, separate personal memory layer**. Keep Mastra as a challenger for compaction, not a prerequisite for memory. Do not build a second compactor from scratch yet.

The deciding question is what Tandoor still needs on a day when Pi never compacts. A single correction must change the next answer. An imported calendar change must update a commitment. A dream should learn from a failed task that night. None should wait for a context threshold. Conversely, a long browser task can fill the context without teaching us anything lasting about the user.

The earlier research correctly identified Mastra as a way to improve compression. It did not establish that compression quality is Tandoor's limiting problem. The local spike below establishes compatibility, not superiority.

Read [memory-spec.md](memory-spec.md) for requirements and [memory-reading-december-2026.txt](memory-reading-december-2026.txt) for the earlier reading list. The reading list includes vendor material and multiple posts by the same authors; it is not 100 independent evaluations of Mastra.

## Three Options

All options keep Pi Durable, one conversation per user, existing Pi model selection, local storage and no embeddings or vector search.

| Decision | Mastra-Led | Custom Compactor | Pi-Native Hybrid |
|---|---|---|---|
| What replaces old context? | Mastra observations returned via Pi's hook | Tandoor's own rolling notes via the same hook | Pi's existing checkpoint summary |
| What maintains personal memory? | Extractors plus Tandoor's evidence and correction logic | Tandoor | Tandoor |
| Main advantage | Tested library interfaces for observation, reflection and extraction | Exact control over structure, attribution and compression | Fewest changes to the active conversation; memory can fail independently |
| Main cost | Model adapter, message conversion and durable state in two systems | Own the prompts, compression limits, retries and recovery | Pi summaries may miss details; targeted recall must recover them |
| When to choose | Better continuity on real long tasks justifies the integration | Both existing compactors fail a concrete requirement we can fix | Default until we see evidence of a compaction problem |

The hybrid is **not** two simultaneous summaries. Pi handles the current task. Tandoor supplies a small current profile, relevant evidence and archive search. If nothing personal changed, there is no reason to rewrite that profile.

## What Ran Locally

Disposable checks outside the repository, Node 24.22.2, Pi AI and Pi Durable 1.7.0, `@mastra/memory` 1.45.0, `@mastra/core` 1.91.0 and `@mastra/libsql` 1.35.1. No live account credentials, provider calls or production data. Pi used in-memory storage; Mastra used a local LibSQL file. No embedding provider or vector index was configured.

| Check | Observed Result |
|---|---|
| Pi default | With three synthetic user entries and a tiny keep-recent threshold, manual compaction selected the first two. Returning `undefined` invoked Pi's summarizer once and the summary submission settled `done`. |
| Custom hook | Calling `models.completeSimple()` with a scripted Pi provider and returning `{ kind: "summary", summary }` placed the summary with one provider call. |
| Mastra through Pi | A minimal text-only AI SDK v2 adapter called the same Pi API. Standalone `observe({ messages, force: true })` produced notes, a text extractor received `Tea`, and Pi placed the notes as its summary. One scripted provider call; no second Pi summarization. |
| Replay | A fresh process reopened the Mastra file and replayed the same IDs and timestamps. It returned the prior notes with `observed: false` and zero model calls. This is **not** proof of crash consistency or out-of-order ingestion. |
| Keyword search | Node's built-in SQLite FTS5 matched `tea` and `coffee` in “Switched from coffee to tea in June”. It missed `chai`. A keyword match alone also cannot tell which preference is current. |
| Dependency footprint | In the isolated npm resolution, 93 installed package paths were reachable from the two Pi packages, 250 from the combined set. The Mastra additions accounted for 157 extra paths including peers and optional dependencies. This is not Tandoor's production bundle size. |

The synthetic provider returned predetermined text. The adapter flattened text prompts and did not handle production roles, cancellation, tool calls, attachments, accounting or provider errors. No real subscription, second live model, automatic overflow, Reflector cycle, structured schema, integrated hybrid memory loop or memory quality was tested. No cost, speed or accuracy winner can be inferred.

### Integration Findings

- `apps/worker/src/runtime.ts` already owns the model registry, extension registration and `conversations.sqlite`. `apps/worker/src/conversation/control.ts` handles manual compaction. No harness fork is needed.
- Pi's `beforeCompact` runs **after** range selection but **before** its built-in summarization checkpoint. Supplying a summary bypasses Pi's normal summary-generation path, not its placement logic. The hook must bound its own output and handle cancellation, retries, usage and manual instructions. Returning `undefined` allows default handling; `decline` skips compaction.
- The input can contain the previous summary. Do not count it as another user statement. Keep source IDs, timestamps and speaker roles; never assume one message per entry. Filter tool payloads before forwarding them.
- Mastra can persist observations before Pi accepts a summary. A stale Pi submission, interruption or fallback can leave Mastra ahead of the conversation. Key work to source ranges and reconcile with accepted Pi entries. Never let an extractor callback perform irreversible work before acceptance.
- Mastra's background buffering and prompt-cache integration normally operate during agent turns. A hook calling `observe()` only at compaction does not automatically inherit that whole pipeline. Running two independent background compaction schedules would defeat the purpose.
- One continuous thread makes Mastra's deprecated cross-thread observation scope irrelevant. It does not eliminate the distinction between a lossy task summary and durable personal evidence.

## What to Borrow

| Source | Useful Idea | Boundary for Tandoor |
|---|---|---|
| Mastra Observer, Reflector and Extractors | Dated, attributed observations; typed updates with previous values; progressive compression | A reflector compresses notes. It does not by itself evaluate failed recalls or learn a skill. |
| Honcho | Distinguish explicit facts from inferred conclusions; revisit beliefs | No separate reasoning server by default. |
| Hindsight | Separate original evidence, retrieval and reflection | Preserve historical versions rather than treating an updated document as the entire timeline. |
| Letta and LangMem | Small editable profiles; separate experiences from reusable procedures | Don't introduce another runtime or Python service. |
| OpenClaw and Hermes | Recheck evidence before promoting a memory; learn reusable skills from outcomes | Keep per-user isolation, sandbox experiments and reversible skill revisions. |
| OptMem and file-based systems | Inspectable history and compact working notes | Avoid two independently writable copies of the same fact. |
| Mem0 OSS | Embedded extraction and update APIs | The inspected Node implementation constructs providers via a factory. A Pi integration needs extra glue; its normal retrieval design does not fit the no-vector requirement. |
| Supermemory and graph-oriented platforms | Profiles, ingestion and temporal relationships | Avoid proprietary service dependencies or additional infrastructure for features we can represent locally. |

Earlier candidates included Limbic, Engram, AI Memory Layer, Mnemosyne and db0. The strongest ideas were evidence invalidation, pluggable inference, temporal replay and context budgeting. Limited adoption or concentrated maintenance made them less compelling as foundational dependencies. Popularity is a screening signal, not evidence of correctness.

## Smallest Useful Build

1. **Index the existing archive.** Keep Pi as the transcript authority. Build a rebuildable per-user FTS5 index keyed to original entries. Support dates, names, aliases, translated query terms and opening the surrounding messages.
2. **Store claims separately from summaries.** Record subject, claim, source ID, speaker, event time, recorded time, status and links to evidence or earlier versions. Distinguish user statements, assistant proposals, inferred beliefs and confirmed outcomes. Keep model judgment for conflicts; enforce identity, provenance and isolation in code.
3. **Update without waiting for compaction.** Apply explicit corrections immediately. Process remaining new turns and authorized account changes in resumable batches. Older backfill must not silently undo a correction. Avoid an extra model call on every turn unless evaluation shows it is needed.
4. **Recall compactly.** Include current profile and commitments, relevant matches and a tool for deeper lookup. Keep retrieval traces for review. If memory is unavailable, ordinary conversation and Pi compaction should continue.
5. **Dream over new evidence.** Review task outcomes and missed or misleading recall. Separate a wrong belief from a bad retrieval cue. Revisit dependent conclusions, but never treat a model's previous inference as new independent support. Version and sandbox skill changes.

Do not turn general web research into a permanent encyclopedia. Remember what the user decided, why, and what worked. Verify changing external facts when needed.

## Decision Gate

Compare the three paths on the same authorized or synthetic long conversation, using the same model, context allowance and personal-memory tools. Keep the original transcript available to all paths. Score answers against source entries, not how polished a summary sounds.

| Scenario | What Must Survive |
|---|---|
| Coffee in January, quit caffeine in June | Correct current recommendation and accurate January answer |
| Assistant suggested a move; user never agreed | No invented user decision |
| Small correction followed by a quiet night | Next-turn correction and nightly update without compaction |
| Tool-heavy task followed by a model with a smaller window | Unfinished work, constraints and confirmed outcomes without overflow |
| Hindi/English paraphrase or a changed event date | Find the source or report uncertainty; verify live state when needed |
| Retry, stale placement or restart | No duplicated evidence, skipped correction or repeated notification |

Measure incorrect claims, missed commitments, recovery from corrections, prompt tokens, background calls, latency and recovery failures. **Adopt Mastra only if it fixes repeated continuity failures at acceptable cost.** Choose a custom compactor only if the failures remain and require control the libraries do not expose. If the problem is bad retrieval or stale evidence, fix that layer instead.

## Primary Sources and Field Notes

### Pinned Interfaces

- Pi Durable implementation: https://unpkg.com/@earendil-works/pi-durable@1.7.0/dist/harness/compaction.js
- Pi Durable hooks: https://unpkg.com/@earendil-works/pi-durable@1.7.0/dist/harness/types.d.ts
- Mastra standalone API: https://unpkg.com/@mastra/memory@1.45.0/dist/processors/observational-memory/observational-memory.d.ts
- Mastra extractor lifecycle: https://unpkg.com/@mastra/memory@1.45.0/dist/processors/observational-memory/extractor.d.ts

### Framework Documentation

- https://mastra.ai/docs/memory/observational-memory
- https://mastra.ai/blog/introducing-memory-extractors
- https://mastra.ai/docs/knowledge/search
- https://honcho.dev/docs/v3/documentation/features/advanced/dreaming
- https://hindsight.ai/oss/developer/api/retain
- https://github.com/letta-ai/ai-memory-sdk
- https://langchain-ai.github.io/langmem/concepts/conceptual_guide/
- https://docs.openclaw.ai/concepts/dreaming
- https://github.com/NousResearch/hermes-agent
- https://github.com/VictorTaelin/OptMem
- https://github.com/mem0ai/mem0/tree/main/mem0-ts/src/oss
- https://supermemory.ai/docs/self-hosting/overview

### Practitioner Accounts

These are design comparisons and implementation experiences, not independent production benchmarks of Mastra's npm package.

- Compression versus reasoning: https://jkrishna.dev/blog/from-compression-to-reasoning/
- Separating observations from promoted memory: https://joelclaw.com/observation-pipeline-persistent-ai-memory
- Failure modes in a Mastra-inspired implementation: https://gavlahh.substack.com/p/i-published-an-ai-memory-fix-then
- Incorrect retrieval versus incorrect facts: https://dev.to/rbert_kovcs_b302f5f2ee7/storing-my-ai-agents-memories-was-easy-maintaining-them-wasnt-1918
- Stale copies of live data: https://dev.to/just_insane/building-a-personal-executive-assistant-part-2-what-i-got-wrong-1gi9
