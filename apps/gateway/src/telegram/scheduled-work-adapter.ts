import { isAdmitted, type MessageReference } from "@tandoor/protocol";
import { conversationKey, type TelegramMessageIdentity } from "@tandoor/shared/scope";
import type { ScheduledWorkInput, ScheduledWorkTarget } from "@tandoor/shared/schedule-model";
import { SCHEDULED_REQUEST_PREFIX } from "@tandoor/shared/scheduling-contract";
import { unary, collectResponse, type ConnectWorker } from "../workers/worker-client.js";
import type { ScheduledExecution, ScheduledWorkAdapter } from "../scheduling/scheduled-work-task.js";
import { telegramIdentityForTarget } from "./destination.js";
import { incompleteWatch, parseWatchCheck, watchRunInstructions } from "../scheduling/schedule-watch-result.js";
import type { BrowserService } from "../browser/browser-service.js";

function scheduledMessageReference(input: ScheduledWorkInput, occurrenceId: string): MessageReference {
  return {
    conversationKey: conversationKey(telegramIdentityForTarget(input.target)),
    requestId: `${SCHEDULED_REQUEST_PREFIX}${occurrenceId}`,
  };
}

export class TelegramScheduledWorkAdapter implements ScheduledWorkAdapter {
  constructor(private readonly options: {
    connectWorker: ConnectWorker;
    isAllowed(identity: TelegramMessageIdentity): boolean;
    ensurePrivateChat(actorId: string): Promise<void>;
    browser?: BrowserService;
  }) {}

  isAllowed(input: ScheduledWorkInput): boolean {
    try { return this.options.isAllowed(telegramIdentityForTarget(input.target)); }
    catch { return false; }
  }

  async prepare(target: ScheduledWorkTarget): Promise<void> {
    if (!this.options.isAllowed(telegramIdentityForTarget(target))) throw new Error("This schedule owner is not allowed.");
    await this.options.ensurePrivateChat(target.actorId);
  }

  async execute(
    input: ScheduledWorkInput, occurrenceId: string, scheduledAt: number, canStart: () => Promise<boolean>, signal: AbortSignal,
    { timeZone, baseline }: { timeZone: string | undefined; baseline: boolean },
  ): Promise<ScheduledExecution> {
    const identity = telegramIdentityForTarget(input.target);
    const quiet = input.deliveryPolicy === "only_on_news";
    const worker = await this.options.connectWorker(input.target.scope);
    const reference = scheduledMessageReference(input, occurrenceId);
    let receipt = await unary(worker, "inspectMessage", reference, { signal });
    if (!await canStart()) {
      if (receipt.status === "queued") await unary(worker, "cancelMessage", { ...reference, queuedOnly: true }, { signal });
      // Stop observing; an already-started worker run can finish on its own.
      return { status: "cancelled" };
    }
    if (receipt.status === "missing") {
      receipt = await unary(worker, "admitMessage", {
        // Keep due work durable in the scheduler while busy, not in a second remote queue.
        onlyIfIdle: true,
        message: {
          ...reference, channel: input.target.channel,
          text: [
            `Scheduled work: ${input.name}\n\n${input.prompt}`,
            quiet
              ? watchRunInstructions(baseline)
              : "This is an automated scheduled run. Do the requested work now and report the result. Do not change schedules unless explicitly requested.",
          ].join("\n\n"),
          attachments: [], senderId: input.target.actorId, senderName: input.target.senderName,
          chatId: String(identity.chatId),
          timestampMs: scheduledAt,
          ...(timeZone ? { timeZone } : {}),
        },
      }, { signal });
    }
    if (receipt.status === "busy") return { status: "busy" };
    if (!isAdmitted(receipt)) throw new Error(`The worker did not admit the scheduled occurrence (${receipt.status}).`);
    if (quiet && receipt.status === "unanswered") return incompleteWatch;
    const { status, response } = await collectResponse(worker, reference, signal);
    await this.options.browser?.finish(input.target.scope.id, reference.requestId).catch(() => undefined);
    if (!quiet) return { status: "completed", response };
    const check = status === "completed" ? parseWatchCheck(response.text) : undefined;
    return check ? { status: "checked", check, attachments: response.attachments } : incompleteWatch;
  }

  async cancel(input: ScheduledWorkInput, occurrenceId: string): Promise<void> {
    const worker = await this.options.connectWorker(input.target.scope);
    const reference = scheduledMessageReference(input, occurrenceId);
    await unary(worker, "cancelMessage", { ...reference, queuedOnly: true }, { timeoutMs: 10_000 });
  }
}
