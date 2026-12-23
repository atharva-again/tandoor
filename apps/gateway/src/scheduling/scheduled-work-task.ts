import { defineTask, type TaskId, type Tx } from "@earendil-works/pi-durable";
import {
  nextRunAt, publicScheduleId, scheduleInput, scheduledTaskState, scheduledWorkOwnerKey,
  type ScheduledWorkCheckpoint, type ScheduledWorkInput, type ScheduledWorkResult, type WatchDelivery,
} from "@tandoor/shared/schedule-model";
import { isRecord } from "@tandoor/shared/validation";
import type { AgentResponse } from "@tandoor/shared/agent-response";
import { ScheduleBook, ScheduleTimeZone, TASK_NAME, finishSchedule, ownsSchedule, scheduleBookKey } from "./schedule-state.js";
import { queueResponseDelivery, type ResponseDeliveryTask } from "../telegram/delivery-task.js";
import { incompleteWatch, type WatchExecution } from "./schedule-watch-result.js";

export type ScheduledExecution =
  | { status: "busy" }
  | { status: "cancelled" }
  | WatchExecution
  | { status: "completed"; response: AgentResponse };

export interface ScheduledWorkAdapter {
  isAllowed(input: ScheduledWorkInput): boolean;
  execute(
    input: ScheduledWorkInput, occurrenceId: string, scheduledAt: number, canStart: () => Promise<boolean>, signal: AbortSignal,
    options: { timeZone: string | undefined; baseline: boolean },
  ): Promise<ScheduledExecution>;
  cancel(input: ScheduledWorkInput, occurrenceId: string): Promise<void>;
}

function occurrenceId(input: ScheduledWorkInput, taskId: TaskId, scheduledAt: number): string {
  // Legacy schedules use an empty ID segment in their persisted worker and delivery receipts.
  return `${input.scheduleId ?? ""}:${taskId}:${scheduledAt}`;
}

function rememberKeys(previous: string[] | undefined, keys: string[]): string[] {
  return [...new Set([...(previous ?? []).filter((key) => !keys.includes(key)), ...keys])].slice(-256);
}

export function createScheduledWorkTask(adapter: ScheduledWorkAdapter, deliveryTask: ResponseDeliveryTask) {
  type TaskIdentity = { id: TaskId; input: ScheduledWorkInput };
  const link = (task: TaskIdentity) => ({ scheduleId: publicScheduleId(task.input, task.id), taskId: task.id });
  const targetKey = (task: TaskIdentity) => scheduleBookKey(task.input.target);
  const aborted = { status: "terminal", outcome: { status: "aborted" } } as const;
  async function advance(tx: Tx, task: TaskIdentity, scheduledAt: number, runCount: number, nextAt: number | undefined) {
    if (nextAt !== undefined) {
      return { status: "sleeping", until: nextAt, checkpoint: { phase: "wait", nextAt, runCount } } as const;
    }
    await finishSchedule(tx, task.input.target, link(task));
    return { status: "terminal", outcome: { status: "completed", result: { runCount, lastRunAt: scheduledAt } } } as const;
  }
  return defineTask<ScheduledWorkInput, ScheduledWorkCheckpoint, ScheduledWorkResult>({
    name: TASK_NAME,
    version: 2,
    initial: (input) => ({ phase: "wait", nextAt: input.firstRunAt, runCount: 0 }),
    migrate: (input, checkpoint) => {
      const parsedInput = scheduleInput(input);
      const parsedCheckpoint = scheduledTaskState({ status: "running", checkpoint })?.checkpoint;
      if (!parsedInput || !parsedCheckpoint) throw new Error("Invalid saved scheduled work.");
      return { input: parsedInput, checkpoint: parsedCheckpoint };
    },
    phases: {
      wait: async (task, runtime, context) => {
        const checkpoint = task.state.checkpoint;
        await runtime.commit(async (tx) => {
          const book = await tx.doc(ScheduleBook, targetKey(task), null);
          if (!ownsSchedule(book, link(task))) return aborted;
          if (checkpoint.nextAt > runtime.now()) return { status: "sleeping", until: checkpoint.nextAt, checkpoint };
          return {
            status: "running",
            checkpoint: { phase: "run", scheduledAt: checkpoint.nextAt, runCount: checkpoint.runCount + 1 },
          };
        }, context);
      },
      run: async (task, runtime, context) => {
        const { scheduledAt, runCount, attempt = 0 } = task.state.checkpoint;
        const currentEntry = async () => {
          if (!adapter.isAllowed(task.input)) return;
          const book = await runtime.snapshot(ScheduleBook, targetKey(task), context);
          const entry = book?.entries[link(task).scheduleId];
          if (entry?.status === "active" && entry.taskId === task.id) return entry;
        };
        let quietPolicy = task.input.deliveryPolicy === "only_on_news";
        let execution: ScheduledExecution;
        try {
          const entry = await currentEntry();
          if (entry) {
            const { input } = entry;
            quietPolicy = input.deliveryPolicy === "only_on_news";
            const { schedule, target } = input;
            const timeZone = ("timeZone" in schedule ? schedule.timeZone : undefined) ??
              (await runtime.snapshot(ScheduleTimeZone, scheduledWorkOwnerKey(target), context))?.timeZone ?? undefined;
            execution = await adapter.execute(
              input, occurrenceId(task.input, task.id, scheduledAt), scheduledAt,
              async () => Boolean(await currentEntry()), runtime.signal, {
                timeZone,
                baseline: input.initialMatch === "baseline" && entry.health?.lastSuccessAt === undefined,
              },
            );
          } else {
            execution = { status: "cancelled" };
          }
        } catch (error) {
          runtime.signal.throwIfAborted();
          runtime.report(error);
          // Admission may have succeeded. Retry the same occurrence, not a new one.
          if (!quietPolicy || attempt < 2) {
            await runtime.sleepUntil(runtime.now() + 30_000, {
              ...task.state.checkpoint, ...(quietPolicy ? { attempt: attempt + 1 } : {}),
            }, context);
            return;
          }
          execution = incompleteWatch;
        }
        switch (execution.status) {
          case "busy":
            await runtime.sleepUntil(runtime.now() + 1_000, task.state.checkpoint, context);
            break;
          case "cancelled":
            await runtime.commit(async (tx) => {
              await finishSchedule(tx, task.input.target, link(task));
              return aborted;
            }, context);
            break;
          case "completed":
          case "checked": {
            const result = execution;
            await runtime.commit(async (tx) => {
              const book = await tx.doc(ScheduleBook, targetKey(task), null);
              const entry = book.entries[link(task).scheduleId];
              if (entry?.status !== "active" || entry.taskId !== task.id) return aborted;
              const now = runtime.now();
              if (result.status === "completed") return {
                status: "running", checkpoint: { phase: "delivery", scheduledAt, runCount, response: result.response },
              };
              const { check, attachments } = result;
              const baseline = entry.input.initialMatch === "baseline" && entry.health?.lastSuccessAt === undefined;
              const seen = new Set(entry.seenKeys);
              const news = baseline ? [] : check.findings.filter(({ key }) => !seen.has(key));
              if (baseline && check.complete) entry.seenKeys = rememberKeys(entry.seenKeys, check.findings.map(({ key }) => key));
              const failures = check.complete ? 0 : (entry.health?.consecutiveFailures ?? 0) + 1;
              const nextAt = !check.complete || !news.length ? nextRunAt(task.input.schedule, scheduledAt, now) : undefined;
              const finalRun = !check.complete && nextAt === undefined;
              const alert = !check.complete && !entry.health?.failureAlertSent && (failures >= 3 || finalRun);
              entry.health = check.complete
                ? { lastCheckedAt: now, lastSuccessAt: now, outcome: news.length ? "reported" : "quiet" }
                : { ...entry.health, lastCheckedAt: now, outcome: "failed", consecutiveFailures: failures };
              if (!alert && !news.length) return advance(tx, task, scheduledAt, runCount, nextAt);
              const notice = alert
                ? finalRun ? `The final check for “${entry.input.name}” was incomplete.`
                  : `I couldn't complete the last ${failures} checks for “${entry.input.name}”. I'll keep trying. Use /scheduled to see the last successful check.`
                : !check.complete ? `Some sources for “${entry.input.name}” could not be checked. The findings above were verified.` : "";
              const watchDelivery: WatchDelivery = {
                keys: news.map(({ key }) => key),
                ...(news.length && entry.input.stopAfterMatch ? { stopAfterMatch: true } : {}),
                ...(alert ? { failureAlert: true } : {}),
              };
              return { status: "running", checkpoint: { phase: "delivery", scheduledAt, runCount, watchDelivery, response: {
                text: [...news.map(({ text }) => text), notice].filter(Boolean).join("\n\n"),
                attachments: news.length ? attachments : [],
              } } };
            }, context);
            break;
          }
        }
      },
      delivery: async (task, runtime, context) => {
        const { response, runCount, scheduledAt, watchDelivery } = task.state.checkpoint;
        await runtime.commit(async (tx) => {
          const book = await tx.doc(ScheduleBook, targetKey(task), null);
          if (!ownsSchedule(book, link(task))) return aborted;
          const deliveryTaskId = await queueResponseDelivery(tx, deliveryTask, {
            target: task.input.target, response, scheduleId: link(task).scheduleId, scheduleTaskId: task.id,
            deliveryId: occurrenceId(task.input, task.id, scheduledAt),
          }, { ownership: { kind: "task", taskId: task.id }, conversationId: task.conversationId });
          return {
            status: "waiting", on: [deliveryTaskId], policy: "allSettled",
            checkpoint: { phase: "settle", scheduledAt, runCount, deliveryTaskId, ...(watchDelivery ? { watchDelivery } : {}) },
          };
        }, context);
      },
      settle: async (task, runtime, context) => {
        const { runCount, scheduledAt, deliveryTaskId, watchDelivery } = task.state.checkpoint;
        await runtime.commit(async (tx) => {
          const book = await tx.doc(ScheduleBook, targetKey(task), null);
          const entry = book.entries[link(task).scheduleId];
          const delivery = await tx.task(deliveryTaskId as TaskId);
          const outcome = delivery?.state.outcome;
          const delivered = outcome?.status === "completed" && isRecord(outcome.result) && outcome.result.status === "delivered";
          const owns = entry?.status === "active" && entry.taskId === task.id;
          if (owns && delivered && watchDelivery) {
            if (watchDelivery.keys.length) entry.seenKeys = rememberKeys(entry.seenKeys, watchDelivery.keys);
            if (watchDelivery.failureAlert && entry.health) entry.health.failureAlertSent = true;
          }
          const nextAt = owns && outcome?.status === "completed" && !(delivered && watchDelivery?.stopAfterMatch)
            ? nextRunAt(task.input.schedule, scheduledAt, runtime.now()) : undefined;
          return advance(tx, task, scheduledAt, runCount, nextAt);
        }, context);
      },
    },
    abort: async (task, runtime, context) => {
      const checkpoint = task.state.checkpoint;
      if (checkpoint.phase === "run" && adapter.isAllowed(task.input)) {
        await adapter.cancel(task.input, occurrenceId(task.input, task.id, checkpoint.scheduledAt))
          .catch((error: unknown) => runtime.report(error));
      }
      await runtime.commit(async (tx) => {
        await finishSchedule(tx, task.input.target, link(task));
        return aborted;
      }, context);
    },
  });
}

export type ScheduledWorkTask = ReturnType<typeof createScheduledWorkTask>;
