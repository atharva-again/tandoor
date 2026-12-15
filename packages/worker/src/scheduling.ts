import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { telegramContextForRun } from "./actor-context.js";
import type { GatewayIntegrationClient } from "./integration-client.js";
import { parseScheduleCreated, parseScheduleText, parseScheduleTimeZone, type ScheduleOperation } from "../../shared/src/scheduling-contract.js";
import { MAX_SCHEDULE_PROMPT_LENGTH, type ScheduleArgs, type ScheduleDeliveryPolicy } from "../../shared/src/schedule-model.js";
import {
  defineExtension,
  defineTool,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";

export interface SchedulingOptions {
  integrationClient: GatewayIntegrationClient;
}

const deliveryPolicy = oneOf(["every_run", "only_on_news"] as const, {
  description: "every_run sends every result. only_on_news is for recurring watches, suppresses successful checks with nothing to report, and alerts after repeated incomplete checks.",
});

const scheduleParameters = obj({
  name: opt(str({
    minLength: 1,
    maxLength: 80,
    description: "Short unique name for this schedule, such as daily-brief or hourly-jobs.",
  })),
  prompt: str({
    minLength: 1,
    maxLength: MAX_SCHEDULE_PROMPT_LENGTH,
    description: "The work the agent should perform on each scheduled run. Preserve the user's requested task faithfully.",
  }),
  deliveryPolicy: opt(deliveryPolicy),
  initialMatch: opt(oneOf(["report", "baseline"] as const, {
    description: "Quiet watches only. Use report for a condition that matters even if already true on the first check. Use baseline only for a request to report changes from the current state, so the first successful check records existing matches without notifying.",
  })),
  stopAfterMatch: opt(bool({
    description: "Quiet watches only. Stop after the first successfully delivered match when the user wants one notification or has a clear one-off goal. Do not use for ongoing monitoring.",
  })),
  type: oneOf(["once", "interval", "daily", "cron"] as const, {
    description: "Use once for a reminder, interval for elapsed-time repeats, daily for a local wall-clock time, or cron for a cron expression.",
  }),
  delayMinutes: opt(int({
    minimum: 1,
    maximum: 525_600,
    description: "For a one-time reminder, minutes from now. Prefer this for relative requests such as 'in 5 minutes'.",
  })),
  runAt: opt(str({
    maxLength: 40,
    description: "For a one-time reminder at a specific date/time, an ISO-8601 timestamp with an explicit UTC offset.",
  })),
  intervalMinutes: opt(int({
    minimum: 1,
    maximum: 525_600,
    description: "For interval schedules, minutes between runs. For example, 60 means hourly. Describe the first run relatively; do not invent a local wall-clock time.",
  })),
  durationMinutes: opt(int({
    minimum: 1,
    maximum: 525_600,
    description: "For a recurring schedule, how long it should continue from creation. Set this when the user gives a duration or end window; do not promise a cutoff unless it is set.",
  })),
  timeOfDay: opt(str({
    maxLength: 5,
    description: "For daily schedules, local 24-hour time HH:MM, such as 10:00.",
  })),
  timeZone: opt(str({
    maxLength: 100,
    description: "IANA time zone for daily and cron schedules. Use the user's saved zone; if none is saved, ask which city to use, resolve its IANA zone, and save it with set_schedule_timezone. Never assume the server's time zone.",
  })),
  cron: opt(str({
    maxLength: 100,
    description: "For cron schedules, a five-field cron expression such as 0 10 * * 1-5.",
  })),
});

const scheduleReference = str({
  minLength: 1,
  maxLength: 100,
  description: "Schedule ID or unique schedule name returned by list_scheduled_work.",
});
const scheduleActionParameters = obj({ schedule: scheduleReference });

const listParameters = obj({});

const timeZoneParameters = obj({
  timeZone: str({
    minLength: 1,
    maxLength: 100,
    description: "IANA time zone resolved from the user's city, for example Asia/Kolkata.",
  }),
  city: opt(str({
    maxLength: 100,
    description: "The city the user gave, used only as a friendly label.",
  })),
});

type ScheduleActionArgs = { schedule: string };
type ListArgs = Record<string, never>;
type TimeZoneArgs = { timeZone: string; city?: string };

export function createSchedulingExtension(options: SchedulingOptions) {
  async function call<T>(
    operation: ScheduleOperation,
    payload: Record<string, unknown>,
    api: ToolExecutionApi,
    context: Context,
    parse: (value: unknown) => T,
  ): Promise<T> {
    const telegram = await telegramContextForRun(api, context);
    return options.integrationClient.execute<T>(
      telegram,
      "tandoor_scheduling",
      operation,
      {
        ...payload,
        actorId: telegram.actorId,
        senderName: telegram.senderName,
        conversationKey: telegram.conversationKey,
        chatId: telegram.chatId,
        chatType: "private",
        channel: telegram.channel,
      },
      parse,
      context.abortSignal,
    );
  }

  const createSchedule = defineTool({
    name: "schedule_work",
    description: [
      "Create a one-time reminder or recurring agent work in this private chat. Preserve the requested task. Use the saved time zone for local clock times; ask which city to use if none is saved, and ask about a time only when context does not resolve its ambiguity. For a specific date/time use an ISO timestamp with an explicit UTC offset; for relative times, confirm using relative wording rather than presenting UTC/server time as local time.",
      "Separate what to check, when to check, and when to reply. If what to check is unclear, ask about that first without offering delivery choices or inventing the task. After the task is clear, ask about timing only if it still matters and is missing.",
      "For a newly requested watch, default to only_on_news and explain it in confirmation. Checking hourly does not imply sending hourly. Use every_run for requested reports, briefs, reminders, or explicitly requested updates after every check. Follow an explicit delivery preference without asking again.",
      "If delivery instructions conflict, do not call this tool until the user clarifies which requirement takes priority. For example, sending a message after every check conflicts with sending only on a change. For a one-time reminder, explain that quiet delivery isn't available rather than silently scheduling it if the user added a conflicting silence rule. Neither policy guarantees no messages at all; do not schedule if the user requires that.",
      "For a condition the user wants to know about, set initialMatch to report even if the condition might already be true. Use baseline only when they want changes from the current state and do not want items that already match. For a single milestone whose first match fulfills the user's goal, or an explicit request to notify once, set stopAfterMatch to true, and confirm that the watch ends after the first alert. 'Tell me when it opens' is normally a single milestone, not a request to ignore an already-open first check. Leave stopAfterMatch unset for ongoing monitoring.",
      "When confirming a quiet schedule, explain that no news means no routine message, repeated failures are reported, and the user can ask when it last checked or use /scheduled. An offer to set up a schedule is not permission to create it. Do not claim that listing connected accounts enumerates calendars or other resources.",
    ].join(" "),
    parameters: scheduleParameters,
    replay: "safe",
    executionMode: "sequential",
    async execute(args: ScheduleArgs, api, context) {
      const result = await call("create", { args, callId: api.callId }, api, context, parseScheduleCreated);
      return {
        output: [{
          type: "text" as const,
          text: [
            `Saved "${result.name}" (${result.schedule}). First run: ${result.firstRunDescription}. Schedule ID: ${result.scheduleId}.`,
            result.deliveryDescription,
          ].filter(Boolean).join(" "),
        }],
        details: {
          scheduleId: result.scheduleId,
          nextRunAt: result.firstRunAt,
          schedule: result.schedule,
        },
      };
    },
  });

  const listSchedules = defineTool({
    name: "list_scheduled_work",
    description: "List scheduled work, including next run and the latest result for quiet checks. Use this when asked when a watch last checked or why it did not send anything. An incomplete check is not the same as a successful check with nothing to report.",
    parameters: listParameters,
    replay: "safe",
    async execute(_args: ListArgs, api, context) {
      const result = await call(
        "list",
        {},
        api,
        context,
        parseScheduleText,
      );
      return { output: [{ type: "text" as const, text: result.text }] };
    },
  });

  function actionTool(
    name: "cancel_scheduled_work" | "pause_scheduled_work" | "resume_scheduled_work",
    operation: "cancel" | "pause" | "resume",
    description: string,
  ) {
    return defineTool({
      name,
      description,
      parameters: scheduleActionParameters,
      replay: "safe",
      executionMode: "sequential",
      async execute(args: ScheduleActionArgs, api, context) {
        const result = await call(
          operation,
          { schedule: args.schedule.trim() },
          api,
          context,
          parseScheduleText,
        );
        return { output: [{ type: "text" as const, text: result.text }] };
      },
    });
  }

  const setScheduleTimeZone = defineTool({
    name: "set_schedule_timezone",
    description:
      "After asking which city to use, resolve it to an IANA time zone and save it for future daily and cron schedules. Never silently use the server's time zone.",
    parameters: timeZoneParameters,
    replay: "safe",
    executionMode: "sequential",
    async execute(args: TimeZoneArgs, api, context) {
      const result = await call(
        "set_timezone",
        { timeZone: args.timeZone, city: args.city },
        api,
        context,
        parseScheduleTimeZone,
      );
      return {
        output: [{
          type: "text" as const,
          text: `Saved ${result.timeZone} as your reminder time zone${result.city ? ` (${result.city})` : ""}.`,
        }],
        details: result,
      };
    },
  });

  const setScheduleDelivery = defineTool({
    name: "set_schedule_delivery",
    description: "Change an existing recurring schedule's delivery policy when its owner explicitly asks. Do not silently change an existing schedule. Confirm what quiet delivery means and how to see the last check when switching to only_on_news.",
    parameters: obj({
      schedule: scheduleReference,
      deliveryPolicy,
    }),
    replay: "safe",
    executionMode: "sequential",
    async execute(args: ScheduleActionArgs & { deliveryPolicy: ScheduleDeliveryPolicy }, api, context) {
      const result = await call("set_delivery", { ...args, schedule: args.schedule.trim() }, api, context, parseScheduleText);
      return { output: [{ type: "text", text: result.text }] };
    },
  });

  return defineExtension({
    name: "tandoor-scheduling",
    tools: [
      createSchedule,
      listSchedules,
      actionTool(
        "cancel_scheduled_work",
        "cancel",
        "Cancel one scheduled task by its ID or unique name.",
      ),
      actionTool(
        "pause_scheduled_work",
        "pause",
        "Pause a scheduled task without deleting it. It can later be resumed with resume_scheduled_work.",
      ),
      actionTool(
        "resume_scheduled_work",
        "resume",
        "Resume a paused schedule. If its next run time has passed, it runs once immediately.",
      ),
      setScheduleTimeZone,
      setScheduleDelivery,
    ],
  });
}
