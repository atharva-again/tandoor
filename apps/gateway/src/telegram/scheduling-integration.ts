import type { IntegrationHandler, IntegrationInput } from "../integrations/integration-routing.js";
import {
  describeFirstRun,
  describeSchedule,
  isScheduleArgs,
  isScheduleDeliveryPolicy,
  type ScheduledWorkOwner,
  type ScheduledWorkTarget,
} from "@tandoor/shared/schedule-model";
import type { ScheduleOperation } from "@tandoor/shared/scheduling-contract";
import { isRecord } from "@tandoor/shared/validation";
import {
  conversationKey,
  type TelegramMessageIdentity,
  type WorkerScope,
  workerScope,
} from "@tandoor/shared/scope";
import type { ScheduleService, ScheduleActionResult, ScheduleSummary } from "../scheduling/schedule-service.js";

export interface TelegramSchedulingIntegrationOptions {
  prepareTarget(target: ScheduledWorkTarget): Promise<void>;
  service: ScheduleService;
}

function validActorId(value: string): boolean {
  const id = Number(value);
  return /^\d{1,20}$/.test(value) && Number.isSafeInteger(id) && id > 0;
}

function parseScheduleRequest(sourceScope: WorkerScope, request: IntegrationInput) {
  const { actorId, payload } = request;
  if (!isRecord(payload)) throw new Error("The scheduling request is invalid.");
  if (!validActorId(actorId)) throw new Error("The Telegram sender could not be verified.");
  if (sourceScope.id !== actorId) {
    throw new Error("Schedules can only be managed by their Telegram owner.");
  }
  const senderName = typeof payload.senderName === "string"
    ? payload.senderName.slice(0, 200)
    : "You";
  const chatId = typeof payload.chatId === "string" ? payload.chatId : "";
  const channel = typeof payload.channel === "string" ? payload.channel : "";
  if (
    !/^\d{1,20}$/.test(chatId) ||
    payload.chatType !== "private" ||
    !channel ||
    channel.length > 100
  ) {
    throw new Error("The scheduling request destination is invalid.");
  }
  const identity: TelegramMessageIdentity = {
    chatId: Number(chatId),
    senderId: Number(actorId),
    chatType: "private",
  };
  if (
    !Number.isSafeInteger(identity.chatId) ||
    !Number.isSafeInteger(identity.senderId) ||
    identity.chatId !== identity.senderId ||
    conversationKey(identity) !== request.conversationKey ||
    String(identity.chatId) !== sourceScope.id
  ) {
    throw new Error("The scheduling request does not match its Telegram conversation.");
  }
  const target: ScheduledWorkTarget = {
    clientId: "telegram",
    scope: sourceScope,
    actorId,
    senderName,
    conversationKey: request.conversationKey,
    channel,
    destination: { chatId, chatType: "private" },
  };
  return { target, payload };
}

function formatScheduleRows(schedules: readonly ScheduleSummary[]): string {
  if (schedules.length === 0) return "You have no scheduled work in this chat.";
  return schedules.map((item) =>
    `${item.id} · ${item.name} · ${describeSchedule(item.schedule)} · ${item.status}` +
    (item.deliveryPolicy !== "only_on_news" ? "" : ` · quiet delivery · ${describeHealth(item.health)}`) +
    (item.nextAt === undefined ? "" : ` · next ${new Date(item.nextAt).toISOString()}`) +
    (item.retryAt === undefined ? "" : ` · delivery retry ${new Date(item.retryAt).toISOString()}`),
  ).join("\n");
}

function describeHealth(health: ScheduleSummary["health"]): string {
  if (health?.lastCheckedAt === undefined) return "no checks recorded yet";
  const outcome = health.outcome === "quiet" ? "nothing to report" : health.outcome === "failed" ? "incomplete" : "found something to report";
  return `last check ${new Date(health.lastCheckedAt).toISOString()} (${outcome})` +
    (health.outcome !== "failed" ? "" : health.lastSuccessAt === undefined ? " · no successful check recorded"
      : ` · last successful check ${new Date(health.lastSuccessAt).toISOString()}`);
}

function displayScheduleName(name: string): string {
  const clean = name.replace(/\s+/g, " ").trim();
  return /^[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)+$/u.test(clean)
    ? clean.replace(/[-_]/g, " ").replace(/(^| )\p{L}/gu, (letter) => letter.toUpperCase())
    : clean;
}

function displayScheduleTime(timestamp: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone, weekday: "short", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true, timeZoneName: "short",
  }).format(timestamp);
}

function displayCadence(schedule: ScheduleSummary["schedule"]): string {
  switch (schedule.type) {
    case "once": return "One-time reminder";
    case "interval": {
      const interval = schedule.intervalMinutes;
      const quantity = interval % 1_440 === 0 ? interval / 1_440 : interval % 60 === 0 ? interval / 60 : interval;
      const unit = interval % 1_440 === 0 ? "day" : interval % 60 === 0 ? "hour" : "minute";
      return quantity === 1 ? `Every ${unit}` : `Every ${quantity} ${unit}s`;
    }
    case "daily": {
      const [hour = 0, minute = "00"] = schedule.timeOfDay.split(":");
      const h = Number(hour);
      return `Every day at ${h % 12 || 12}:${minute} ${h < 12 ? "AM" : "PM"} (${schedule.timeZone})`;
    }
    case "cron": return `Custom schedule (${schedule.timeZone})`;
  }
}

function formatScheduleList(schedules: readonly ScheduleSummary[], savedTimeZone?: string): string {
  if (!schedules.length) return "You have no scheduled work in this chat.";
  const blocks = schedules.map((item, index) => {
    const { schedule, health } = item;
    const timeZone = ("timeZone" in schedule ? schedule.timeZone : undefined) ?? savedTimeZone ?? "UTC";
    const time = (value: number) => displayScheduleTime(value, timeZone);
    const paused = item.status === "paused";
    const quiet = item.deliveryPolicy === "only_on_news";
    const lines = [
      `${index + 1}. ${displayScheduleName(item.name)}`,
      `   ${displayCadence(schedule)}${paused ? " · Paused" : ""}`,
      ...(paused ? [] : item.nextAt !== undefined ? [`   Next: ${time(item.nextAt)}`]
        : item.retryAt !== undefined ? [`   Delivery retry: ${time(item.retryAt)}`]
          : ["   Run in progress or waiting to start"]),
    ];
    if (quiet) {
      lines.push("   Only notifies when there’s news or checks keep failing");
      if (item.stopAfterMatch) lines.push("   Stops after the first matching alert");
      if (health?.lastCheckedAt === undefined) lines.push("   No checks recorded yet");
      else {
        const result = health.outcome === "quiet" ? "nothing to report"
          : health.outcome === "failed" ? "incomplete" : "found something to report";
        lines.push(`   Last check: ${time(health.lastCheckedAt)} (${result})`);
        if (health.outcome === "failed") {
          lines.push(health.lastSuccessAt === undefined ? "   No successful check recorded"
            : `   Last successful check: ${time(health.lastSuccessAt)}`);
        }
      }
    }
    return lines.join("\n");
  });
  return ["Scheduled Work", ...blocks, "To change a schedule, just ask Tandoor and include its name."].join("\n\n");
}

function describeDelivery(policy: ScheduleSummary["deliveryPolicy"], watch?: Pick<ScheduleSummary, "initialMatch" | "stopAfterMatch">): string {
  return policy === "only_on_news"
    ? [
      "Quiet delivery: I’ll message you when there’s news or after three consecutive incomplete checks. No routine “nothing new” messages. Use /scheduled to see the last check.",
      watch?.initialMatch === "baseline" ? "The first successful check sets a starting point without sending a match alert." : "",
      watch?.stopAfterMatch ? "The watch stops after the first matching alert is delivered." : "",
    ].filter(Boolean).join(" ")
    : "Delivery: Every run.";
}

function describeAction(result: ScheduleActionResult): string {
  switch (result.action) {
    case "cancel":
      return result.status === "cancelled"
        ? `Cancelled schedule "${result.name}".`
        : `Schedule "${result.name}" has already finished.`;
    case "pause":
      return result.status === "paused"
        ? `Paused "${result.name}". It will resume at its next scheduled time when resumed.`
        : `Schedule "${result.name}" is already paused.`;
    case "resume":
      return `Resumed "${result.name}". Schedule ID: ${result.scheduleId}.`;
  }
}

export class TelegramSchedulingIntegration {
  constructor(private readonly options: TelegramSchedulingIntegrationOptions) {}

  operations(allowedUserIds: ReadonlySet<string>): Record<ScheduleOperation, IntegrationHandler> {
    const service = this.options.service;
    const operation = (
      run: (target: ScheduledWorkTarget, payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
    ): IntegrationHandler => async (scope, request) => {
      if (!allowedUserIds.has(scope.id)) throw new Error("This schedule owner is no longer allowed.");
      const { target, payload } = parseScheduleRequest(scope, request);
      return JSON.stringify(await run(target, payload));
    };
    const manage = (action: "cancel" | "pause" | "resume") => operation(async (target, payload) => {
      if (typeof payload.schedule !== "string" || !payload.schedule.trim()) {
        throw new Error("A schedule ID or name is required.");
      }
      return { text: describeAction(await service.manageSchedule(action, target, payload.schedule.trim())) };
    });

    return {
      create: operation(async (target, payload) => {
        if (!isScheduleArgs(payload.args) || typeof payload.callId !== "string") {
          throw new Error("The schedule details are invalid.");
        }
        const args = payload.args;
        await this.options.prepareTarget(target);
        const created = await service.createSchedule(
          target,
          args,
          payload.callId,
        );
        return {
          ...created,
          schedule: describeSchedule(created.schedule),
          deliveryDescription: describeDelivery(created.deliveryPolicy, created),
          firstRunDescription: describeFirstRun(
            created.schedule,
            created.firstRunAt,
            args.delayMinutes,
          ),
        };
      }),
      list: operation(async (target) => ({ text: formatScheduleRows(await service.listSchedules(target)) })),
      set_delivery: operation(async (target, payload) => {
        if (typeof payload.schedule !== "string" || !payload.schedule.trim() || !isScheduleDeliveryPolicy(payload.deliveryPolicy)) {
          throw new Error("A schedule ID or name and a delivery policy are required.");
        }
        const name = await service.setDeliveryPolicy(target, payload.schedule.trim(), payload.deliveryPolicy);
        return { text: `Updated "${name}". ${describeDelivery(payload.deliveryPolicy)}` };
      }),
      cancel: manage("cancel"),
      pause: manage("pause"),
      resume: manage("resume"),
      set_timezone: operation(async (target, payload) => {
        if (typeof payload.timeZone !== "string") throw new Error("A time zone is required.");
        const timeZone = payload.timeZone.trim();
        const city = typeof payload.city === "string" ? payload.city.trim().slice(0, 100) : "";
        const saved = await service.setTimeZone(target, timeZone, city || timeZone);
        return { timeZone: saved.timeZone, ...(city ? { city: saved.label } : {}) };
      }),
    };
  }

  async command(
    scope: WorkerScope,
    identity: TelegramMessageIdentity,
    instructions: string,
  ): Promise<string> {
    const service = this.options.service;
    const actualScope = workerScope(identity);
    if (actualScope.id !== scope.id) {
      throw new Error("The scheduled command does not match this Telegram conversation.");
    }
    const owner: ScheduledWorkOwner = {
      clientId: "telegram",
      conversationKey: conversationKey(identity),
      scope: actualScope,
    };
    const [action = "", ...rest] = instructions.trim().split(/\s+/);
    const query = rest.join(" ").trim();
    if (!action) {
      const [schedules, timeZone] = await Promise.all([service.listSchedules(owner), service.savedTimeZone(owner)]);
      return formatScheduleList(schedules, timeZone);
    }
    if ((action === "quiet" || action === "every-run") && query) {
      const policy = action === "quiet" ? "only_on_news" : "every_run";
      const name = await service.setDeliveryPolicy(owner, query, policy);
      return `Updated "${name}". ${describeDelivery(policy)}`;
    }
    if (action !== "cancel" || !query) {
      return "Use /scheduled to list work, /scheduled quiet <ID> for quiet delivery, /scheduled every-run <ID> to deliver every result, or /scheduled cancel <ID> to cancel.";
    }
    return describeAction(await service.manageSchedule("cancel", owner, query));
  }
}
