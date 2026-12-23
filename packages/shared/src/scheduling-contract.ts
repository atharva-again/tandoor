import { isRecord } from "./validation.js";

export const SCHEDULING_SERVICE = "tandoor_scheduling";
export const SCHEDULED_REQUEST_PREFIX = "tandoor-scheduled:";
export const MAX_SCHEDULE_PROMPT_LENGTH = 8_000;

export type ScheduleDeliveryPolicy = "every_run" | "only_on_news";
export type ScheduleInitialMatch = "report" | "baseline";
export type WatchOptions = { initialMatch?: ScheduleInitialMatch; stopAfterMatch?: boolean };

export interface ScheduleArgs extends WatchOptions {
  name?: string;
  prompt: string;
  deliveryPolicy?: ScheduleDeliveryPolicy;
  type: "once" | "interval" | "daily" | "cron";
  delayMinutes?: number;
  runAt?: string;
  intervalMinutes?: number;
  durationMinutes?: number;
  timeOfDay?: string;
  timeZone?: string;
  cron?: string;
}

const scheduleOperations = ["create", "list", "cancel", "pause", "resume", "set_timezone", "set_delivery"] as const;
export type ScheduleOperation = (typeof scheduleOperations)[number];

export function isScheduleOperation(value: string): value is ScheduleOperation {
  return scheduleOperations.some((operation) => operation === value);
}

export function parseScheduleCreated(value: unknown) {
  if (
    !isRecord(value) || typeof value.scheduleId !== "string" || typeof value.name !== "string" ||
    typeof value.firstRunAt !== "number" || typeof value.firstRunDescription !== "string" ||
    typeof value.schedule !== "string"
  ) throw new Error("The scheduler returned invalid schedule details.");
  return {
    scheduleId: value.scheduleId, name: value.name, firstRunAt: value.firstRunAt,
    firstRunDescription: value.firstRunDescription, schedule: value.schedule,
    deliveryDescription: typeof value.deliveryDescription === "string" ? value.deliveryDescription : undefined,
  };
}

export function parseScheduleText(value: unknown) {
  if (!isRecord(value) || typeof value.text !== "string") {
    throw new Error("The scheduler returned an invalid result.");
  }
  return { text: value.text };
}

export function parseScheduleTimeZone(value: unknown) {
  if (
    !isRecord(value) || typeof value.timeZone !== "string" ||
    (value.city !== undefined && typeof value.city !== "string")
  ) throw new Error("The scheduler returned an invalid time zone.");
  return { timeZone: value.timeZone, ...(typeof value.city === "string" ? { city: value.city } : {}) };
}
