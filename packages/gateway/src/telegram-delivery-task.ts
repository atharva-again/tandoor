import { defineDoc, defineTask, type TaskOptions, type Tx } from "@earendil-works/pi-durable";
import { isAgentResponse, type AgentResponse } from "../../shared/src/agent-response.js";
import { isRecord, isScheduledWorkTarget, type ScheduledWorkTarget } from "../../shared/src/schedule-model.js";
import { ScheduleBook, ownsSchedule, revokeSchedulesForDestination, scheduleBookKey } from "./schedule-state.js";
import {
  albumFitsUploadBudget, standaloneFile,
  type LegacyTelegramDeliveryPart, type TelegramAlbumOperation, type TelegramDelivery, type TelegramDeliveryOperation,
} from "./telegram-delivery.js";
import { deliveryRetryDelay, sendTelegram, sendTelegramOnce } from "./telegram-send-policy.js";
import { telegramIdentityForTarget } from "./telegram-destination.js";
import { saveReplyChoices } from "./telegram-reply-choices.js";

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
// Older tasks can still carry the payload inline.
type StoredDeliveryInput = ResponseDeliveryInput | (ResponseDeliveryAddress & { payload: "document" });
const DeliveryPayload = defineDoc<{ response: AgentResponse | null }>({
  kind: "tandoor.response-delivery-payload", version: 1, scope: "task",
  initial: () => ({ response: null }), checkpointWhen: () => true,
});
const LegacyDeliveryPlan = defineDoc<{ parts: LegacyTelegramDeliveryPart[] | null }>({
  kind: "tandoor.response-delivery-plan", version: 1, scope: "task",
  initial: () => ({ parts: null }), checkpointWhen: () => true,
});
type DeliveryStep = { id: string; operation: TelegramDeliveryOperation };
// File indexes refer to the immutable payload, so replacing an album does not rewrite its bytes.
const DeliveryPlan = defineDoc<{ steps: DeliveryStep[] | null }>({
  kind: "tandoor.telegram-delivery-plan", version: 1, scope: "task",
  initial: () => ({ steps: null }), checkpointWhen: () => true,
});

type DeliveryResult = { status: "delivered" | "partial" | "skipped" | "unreachable" };
type DeliveryProgress = { attempt: number; rejected?: boolean; firstPartRejected?: boolean };
type DeliveryContinuation = DeliveryProgress & { next: string | null; planMode?: never };
type SendCheckpoint = DeliveryContinuation & { phase: "send" };
type DeliveryCheckpoint =
  | SendCheckpoint
  | (DeliveryContinuation & { phase: "upload-intent" })
  | (DeliveryProgress & { phase: "send"; planMode: "legacy" | "grouped"; previousIndex: number })
  | (DeliveryProgress & { phase: "upgrade-v2"; previousIndex: number; previousFile?: number; inFlight: boolean });

const noticeId = "notice";
const incompleteNotice: TelegramDeliveryOperation = {
  kind: "text", text: "One or more parts of this response may not have been delivered.", replay: "retry",
};

function isStoredDeliveryInput(input: unknown): input is StoredDeliveryInput {
  return isRecord(input) && isScheduledWorkTarget(input.target) && typeof input.deliveryId === "string" &&
    (input.scheduleId === undefined || typeof input.scheduleId === "string") &&
    (input.scheduleTaskId === undefined || typeof input.scheduleTaskId === "number") &&
    (input.replyToMessageId === undefined || typeof input.replyToMessageId === "number") &&
    (input.presentation === undefined ||
      (isRecord(input.presentation) && typeof input.presentation.statusMessageId === "number" &&
        (input.presentation.editMessageId === undefined || typeof input.presentation.editMessageId === "number"))) &&
    ("response" in input ? isAgentResponse(input.response) : input.payload === "document");
}

function isIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function numberSteps(operations: TelegramDeliveryOperation[]): DeliveryStep[] {
  return operations.map((operation, index) => ({ id: `part:${index}`, operation }));
}

function individualSteps(
  id: string, { files: [first, ...rest] }: TelegramAlbumOperation, replay: TelegramDeliveryOperation["replay"],
): [DeliveryStep, ...DeliveryStep[]] {
  const step = (file: typeof first, index: number): DeliveryStep => ({
    id: `${id}:file:${index}`, operation: standaloneFile(file, replay),
  });
  return [step(first, 0), ...rest.map((file, index) => step(file, index + 1))];
}

function resumeAt(progress: DeliveryProgress, steps: DeliveryStep[], index: number): SendCheckpoint {
  return { ...progress, phase: "send", next: steps[index]?.id ?? (progress.rejected && index === steps.length ? noticeId : null) };
}

function advance(checkpoint: SendCheckpoint, steps: DeliveryStep[], index: number, incomplete: boolean): SendCheckpoint {
  const rejected = checkpoint.rejected || incomplete;
  return {
    ...checkpoint,
    next: steps[index + 1]?.id ?? (rejected && checkpoint.next !== noticeId ? noticeId : null),
    attempt: 0,
    ...(incomplete ? { rejected: true, ...(index === 0 ? { firstPartRejected: true } : {}) } : {}),
  };
}

export async function queueResponseDelivery(
  tx: Tx, task: ResponseDeliveryTask, { response, ...address }: ResponseDeliveryInput, options: TaskOptions,
) {
  const id = await tx.createTask(task, { ...address, payload: "document" }, options);
  (await tx.doc(DeliveryPayload, id)).response = response;
  return id;
}

export function createTelegramDeliveryTask(delivery: TelegramDelivery, legacyDeliveredIds: ReadonlySet<string> = new Set()) {
  const terminal = (status: DeliveryResult["status"]) => ({
    status: "terminal", outcome: { status: "completed", result: { status } },
  }) as const;

  return defineTask<StoredDeliveryInput, DeliveryCheckpoint, DeliveryResult>({
    name: "tandoor.response-delivery",
    // Older gateways must not interpret operation IDs as their numeric delivery cursors.
    version: 3,
    initial: () => ({ phase: "send", planMode: "grouped", previousIndex: 0, attempt: 0 }),
    migrate: (input, checkpoint, version) => {
      if ((version !== 1 && version !== 2) || !isStoredDeliveryInput(input) || !isRecord(checkpoint) ||
        (checkpoint.phase !== "send" && (version !== 2 || checkpoint.phase !== "upload-intent")) ||
        !isIndex(checkpoint.nextPart) || !isIndex(checkpoint.attempt)) {
        throw new Error("Invalid saved response delivery.");
      }
      const progress = {
        attempt: checkpoint.attempt,
        ...(checkpoint.rejected === true ? { rejected: true } : {}),
        ...(checkpoint.firstPartRejected === true ? { firstPartRejected: true } : {}),
      };
      if (version === 1 && "layout" in input) throw new Error("Cannot resume a v1 grouped response delivery with a different plan.");
      const mode = version === 1 ? "legacy" : checkpoint.planMode;
      if (mode === "legacy" || mode === "grouped") {
        if (checkpoint.phase !== "send" || checkpoint.nextFile !== undefined) throw new Error("Invalid unplanned Telegram delivery.");
        return { input, checkpoint: { ...progress, phase: "send", planMode: mode, previousIndex: checkpoint.nextPart } };
      }
      if (mode !== undefined || (checkpoint.nextFile !== undefined && !isIndex(checkpoint.nextFile))) {
        throw new Error("Invalid saved Telegram delivery cursor.");
      }
      return { input, checkpoint: {
        ...progress, phase: "upgrade-v2", previousIndex: checkpoint.nextPart, inFlight: checkpoint.phase === "upload-intent",
        ...(checkpoint.nextFile === undefined ? {} : { previousFile: checkpoint.nextFile }),
      } };
    },
    phases: {
      "upgrade-v2": async ({ id, input, state }, runtime, context) => {
        if (legacyDeliveredIds.has(input.deliveryId)) {
          await runtime.commit(() => terminal("delivered"), context);
          return;
        }
        const { phase: _, previousIndex, previousFile, inFlight, ...progress } = state.checkpoint;
        const legacy = (await runtime.snapshot(LegacyDeliveryPlan, id, context))?.parts;
        if (!legacy) throw new Error("The legacy Telegram delivery plan is missing.");
        const steps = numberSteps(legacy.map((part) => {
          if (part.kind === "file") return standaloneFile(part.file, "retry");
          return part.kind === "album" ? { ...part, replay: "once" } : { ...part, replay: "retry" };
        }));
        let index = previousIndex;
        if (previousFile !== undefined) {
          const step = steps[index];
          if (step?.operation.kind !== "album" || previousFile > step.operation.files.length ||
            (inFlight && previousFile === step.operation.files.length)) {
            throw new Error("The legacy album fallback cursor is invalid.");
          }
          steps.splice(index, 1, ...individualSteps(step.id, step.operation, "once"));
          index += previousFile;
        }
        let checkpoint = resumeAt(progress, steps, index);
        if (inFlight) {
          if (steps[index]?.operation.replay !== "once") throw new Error("The legacy upload intent is invalid.");
          checkpoint = advance(checkpoint, steps, index, true);
        }
        await runtime.commit(async (tx) => {
          (await tx.doc(DeliveryPlan, id)).steps = steps;
          await tx.retireDoc(LegacyDeliveryPlan, id);
          return { status: "running", checkpoint };
        }, context);
      },
      send: async ({ id, input, state }, runtime, context) => {
        const { target, deliveryId, scheduleId, scheduleTaskId } = input;
        if (target.clientId !== "telegram") throw new Error("The response delivery client is unavailable.");
        if (legacyDeliveredIds.has(deliveryId)) {
          await runtime.commit(() => terminal("delivered"), context);
          return;
        }
        const revoked = scheduleId !== undefined &&
          !ownsSchedule(await runtime.snapshot(ScheduleBook, scheduleBookKey(target), context), {
            scheduleId, ...(scheduleTaskId === undefined ? {} : { taskId: scheduleTaskId }),
          });
        if (revoked || !delivery.isAllowed(target)) {
          await delivery.cleanup(input);
          await runtime.commit(() => terminal("skipped"), context);
          return;
        }
        const checkpoint = state.checkpoint;
        const loadResponse = async () => {
          const response = "response" in input ? input.response : (await runtime.snapshot(DeliveryPayload, id, context))?.response;
          if (!response) throw new Error("The durable response delivery payload is missing.");
          return response;
        };
        if (checkpoint.planMode) {
          const { phase: _, planMode, previousIndex, ...progress } = checkpoint;
          const steps = numberSteps(delivery.plan(await loadResponse(), planMode));
          await runtime.commit(async (tx) => {
            (await tx.doc(DeliveryPlan, id)).steps = steps;
            for (const { operation } of steps) {
              if (operation.kind === "text" && operation.offer) {
                await saveReplyChoices(tx, target.conversationKey, telegramIdentityForTarget(target),
                  operation.offer, operation.text, runtime.now());
              }
            }
            return { status: "running", checkpoint: resumeAt(progress, steps, previousIndex) };
          }, context);
          return;
        }
        const steps = (await runtime.snapshot(DeliveryPlan, id, context))?.steps;
        if (!steps) throw new Error("The durable Telegram delivery plan is missing.");
        const { next, attempt, rejected, firstPartRejected } = checkpoint;
        const notice = next === noticeId;
        const index = notice || next === null ? steps.length : steps.findIndex((step) => step.id === next);
        const keepPreview = index > 0 && !firstPartRejected && steps[0]?.operation.kind === "text";
        if (next === null) {
          await delivery.cleanup(input, keepPreview);
          await runtime.commit(() => terminal(rejected ? "partial" : "delivered"), context);
          return;
        }
        const operation = notice ? incompleteNotice : steps[index]?.operation;
        if (!operation) throw new Error("The next Telegram delivery operation is missing.");
        const attachments = operation.kind === "text" ? [] : (await loadResponse()).attachments;
        const splitAlbum = async (album: TelegramAlbumOperation, replay: TelegramDeliveryOperation["replay"]) => {
          const files = individualSteps(next, album, replay);
          await runtime.commit(async (tx) => {
            (await tx.doc(DeliveryPlan, id)).steps = [...steps.slice(0, index), ...files, ...steps.slice(index + 1)];
            return { status: "running", checkpoint: { ...checkpoint, next: files[0].id, attempt: 0 } };
          }, context);
        };
        // Plans saved before the byte cap can still contain oversized albums that have not been attempted.
        if (operation.kind === "album" && !albumFitsUploadBudget(operation, attachments)) {
          await splitAlbum(operation, "retry");
          return;
        }
        // Resolve indexes and build uploads before an intent can be mistaken for a send on recovery.
        const send = delivery.prepare(notice ? { target, deliveryId } : input, operation, attachments, index === 0);
        const result = operation.replay === "once"
          ? await sendTelegramOnce(runtime, () => runtime.commit(() => ({
            status: "running", checkpoint: { ...advance(checkpoint, steps, index, true), phase: "upload-intent" },
          }), context), send)
          : await sendTelegram(runtime, send);
        if (result.kind === "unreachable") {
          await delivery.cleanup(input, keepPreview);
          await runtime.commit(async (tx) => {
            await revokeSchedulesForDestination(tx, target);
            return terminal("unreachable");
          }, context);
          return;
        }
        if (result.kind === "retry" || (result.kind === "unconfirmed" && operation.replay === "retry")) {
          const minimumDelay = result.kind === "retry" ? result.minimumDelayMs : undefined;
          await runtime.sleepUntil(runtime.now() + deliveryRetryDelay(attempt, minimumDelay), {
            ...checkpoint, attempt: Math.min(attempt + 1, 12),
          }, context);
          return;
        }
        if (result.kind === "rejected" && operation.kind === "album") {
          await splitAlbum(operation, "once");
          return;
        }
        await runtime.commit(() => ({
          status: "running", checkpoint: advance(checkpoint, steps, index, result.kind !== "sent"),
        }), context);
      },
      "upload-intent": async ({ state }, runtime, context) => {
        // The intent already holds the continuation for an unconfirmed upload.
        await runtime.commit(() => ({ status: "running", checkpoint: { ...state.checkpoint, phase: "send" } }), context);
      },
    },
    abort: async ({ input }, runtime, context) => {
      if (input.target.clientId === "telegram") await delivery.cleanup(input);
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}

export type ResponseDeliveryTask = ReturnType<typeof createTelegramDeliveryTask>;
