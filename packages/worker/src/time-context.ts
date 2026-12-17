import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import type { AgentMessage } from "../../shared/src/grpc.js";
import { SCHEDULED_REQUEST_PREFIX } from "../../shared/src/scheduling-contract.js";

function formatTime(timestampMs: number, timeZone?: string): string | undefined {
  const date = new Date(timestampMs);
  if (!Number.isFinite(date.getTime()) || timestampMs <= 0) return;
  const utc = date.toISOString();
  if (!timeZone || timeZone === "UTC") return `${utc} (UTC)`;
  try {
    const local = new Intl.DateTimeFormat("en-GB", {
      timeZone, dateStyle: "full", timeStyle: "medium", hourCycle: "h23",
    }).format(date);
    return `${local} (${timeZone}; ${utc} UTC)`;
  } catch {
    return `${utc} (UTC)`;
  }
}

export function inputTimeContext(message: AgentMessage, admittedAt: number): string | undefined {
  const time = formatTime(message.timestampMs, message.timeZone);
  if (message.requestId.startsWith(SCHEDULED_REQUEST_PREFIX)) {
    const start = formatTime(admittedAt, message.timeZone);
    return [
      "<tandoor-time>",
      ...(time ? [`Scheduled occurrence due: ${time}`] : []),
      `Scheduled run started: ${start}`,
      "</tandoor-time>",
    ].join("\n");
  }
  if (time) return `<tandoor-time>\nMessage sent: ${time}\n</tandoor-time>`;
}

export const TimeContext = defineExtension({
  name: "tandoor-time-context",
  hooks: [hook(GenerationTask, {
    beforeRequest({ messages }, api) {
      const now = api.now();
      const clock = [
        "<tandoor-clock>",
        `Current time: ${new Date(now).toISOString()} (UTC).`,
        "Use the supplied clock, not an assumed date. For a user's message, interpret relative dates such as today and yesterday from its Message sent timestamp, even if the response was delayed. For scheduled work, use Scheduled run started, not the due time or schedule creation date. Use the supplied local time zone if available; otherwise UTC is not necessarily the user's local date. Ask for the time zone if that distinction matters.",
        "</tandoor-clock>",
      ].join("\n");
      const [first, ...rest] = messages;
      // Keep the clock request-local: don't save it as a standing date in conversation history.
      if (first?.role === "system") {
        return { messages: [{ ...first, sections: { ...first.sections, tandoorClock: clock } }, ...rest] };
      }
      return { messages: [{ role: "system", content: clock, timestamp: now }, ...messages] };
    },
  })],
});
