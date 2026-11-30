import { defineDoc, defineTask, type TaskOptions, type Tx } from "@earendil-works/pi-durable";
import type { AgentResponse } from "../../shared/src/agent-response.js";
import type { ScheduledWorkTarget } from "../../shared/src/schedule-model.js";
import { ScheduleBook, ownsSchedule, revokeSchedulesForDestination, scheduleBookKey } from "./schedule-state.js";

export type ResponsePresentation = { statusMessageId: number; editMessageId?: number };
export type ResponseDeliveryAddress = {
  target: ScheduledWorkTarget;
  deliveryId: string;
  scheduleId?: string;
  scheduleTaskId?: number;
  presentation?: ResponsePresentation;
  replyToMessageId?: number;
};
export type ResponseDeliveryInput = ResponseDeliveryAddress & { response: AgentResponse };
// Previously queued version-1 tasks still carry the payload inline.
type StoredDeliveryInput = ResponseDeliveryInput | (ResponseDeliveryAddress & { payload: "document" });
const DeliveryPayload = defineDoc<{ response: AgentResponse | null }>({
  kind: "tandoor.response-delivery-payload", version: 1, scope: "task",
  initial: () => ({ response: null }), checkpointWhen: () => true,
});

type DeliveryResult = { status: "delivered" | "partial" | "skipped" | "unreachable" };
export type DeliveryDisposition = { kind: "delivered"; response: AgentResponse } | { kind: "skipped" | "aborted" };
export type DeliveryFailure =
  | { kind: "retry"; minimumDelayMs?: number }
  | { kind: "unreachable" }
  | { kind: "rejected" };

const incompleteNotice = "One or more parts of this response could not be delivered.";
type DeliveryCheckpoint = {
  phase: "send";
  nextPart: number;
  attempt: number;
  rejected?: boolean;
  firstPartRejected?: boolean;
};

export interface ResponseDeliveryAdapter {
  isAllowed(target: ScheduledWorkTarget): boolean;
  partCount(response: AgentResponse): number;
  sendPart(input: ResponseDeliveryInput, index: number, signal: AbortSignal): Promise<void>;
  classifyFailure(error: unknown): DeliveryFailure;
  cleanup(input: ResponseDeliveryAddress, disposition: DeliveryDisposition): Promise<void>;
}

export function deliveryRetryDelay(attempt: number, minimumDelayMs = 0): number {
  return Math.max(Math.min(60 * 60_000, 1_000 * 2 ** Math.min(attempt, 12)), minimumDelayMs);
}

export async function queueResponseDelivery(
  tx: Tx, task: ResponseDeliveryTask, { response, ...address }: ResponseDeliveryInput, options: TaskOptions,
) {
  const id = await tx.createTask(task, { ...address, payload: "document" }, options);
  (await tx.doc(DeliveryPayload, id)).response = response;
  return id;
}

export function createResponseDeliveryTask(
  adapters: ReadonlyMap<string, ResponseDeliveryAdapter>,
  legacyDeliveredIds: ReadonlySet<string> = new Set(),
) {
  const terminal = (status: DeliveryResult["status"]) => ({
    status: "terminal", outcome: { status: "completed", result: { status } },
  }) as const;

  return defineTask<StoredDeliveryInput, DeliveryCheckpoint, DeliveryResult>({
    name: "tandoor.response-delivery",
    version: 1,
    initial: () => ({ phase: "send", nextPart: 0, attempt: 0 }),
    phases: {
      send: async ({ id, input, state }, runtime, context) => {
        const { target, deliveryId, scheduleId, scheduleTaskId } = input;
        const adapter = adapters.get(target.clientId);
        if (!adapter) throw new Error("The response delivery client is unavailable.");
        if (legacyDeliveredIds.has(deliveryId)) {
          await runtime.commit(() => terminal("delivered"), context);
          return;
        }
        const revoked = scheduleId !== undefined &&
          !ownsSchedule(await runtime.snapshot(ScheduleBook, scheduleBookKey(target), context), {
            scheduleId, ...(scheduleTaskId === undefined ? {} : { taskId: scheduleTaskId }),
          });
        if (revoked || !adapter.isAllowed(target)) {
          await adapter.cleanup(input, { kind: "skipped" });
          await runtime.commit(() => terminal("skipped"), context);
          return;
        }
        const response = "response" in input ? input.response : (await runtime.snapshot(DeliveryPayload, id, context))?.response;
        if (!response) throw new Error("The durable response delivery payload is missing.");
        const { nextPart, attempt, rejected, firstPartRejected } = state.checkpoint;
        const partCount = adapter.partCount(response);
        const notice = rejected && nextPart === partCount;
        if (nextPart >= partCount && !notice) {
          await adapter.cleanup(input, firstPartRejected ? { kind: "skipped" } : { kind: "delivered", response });
          await runtime.commit(() => terminal(rejected ? "partial" : "delivered"), context);
          return;
        }
        const advanced = { ...state.checkpoint, nextPart: nextPart + 1, attempt: 0 };
        try {
          if (notice) {
            await adapter.sendPart({ target, deliveryId, response: { text: incompleteNotice, attachments: [] } }, 0, runtime.signal);
          } else {
            await adapter.sendPart({ ...input, response }, nextPart, runtime.signal);
          }
        } catch (error) {
          runtime.signal.throwIfAborted();
          runtime.report(error);
          const failure = adapter.classifyFailure(error);
          switch (failure.kind) {
            case "unreachable":
              await adapter.cleanup(input, { kind: "skipped" });
              await runtime.commit(async (tx) => {
                await revokeSchedulesForDestination(tx, target);
                return terminal("unreachable");
              }, context);
              return;
            case "retry":
              await runtime.sleepUntil(runtime.now() + deliveryRetryDelay(attempt, failure.minimumDelayMs), {
                ...state.checkpoint, attempt: Math.min(attempt + 1, 12),
              }, context);
              return;
            case "rejected":
              advanced.rejected = true;
              if (nextPart === 0) advanced.firstPartRejected = true;
          }
        }
        await runtime.commit(() => ({ status: "running", checkpoint: advanced }), context);
      },
    },
    abort: async ({ input }, runtime, context) => {
      await adapters.get(input.target.clientId)?.cleanup(input, { kind: "aborted" });
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}

export type ResponseDeliveryTask = ReturnType<typeof createResponseDeliveryTask>;
