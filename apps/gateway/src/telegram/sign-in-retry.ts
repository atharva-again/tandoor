import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDocFamily, type DocumentReader } from "@earendil-works/pi-durable";
import type { IntegrationInput } from "../integrations/integration-routing.js";
import { mcpServerDisplayName } from "@tandoor/shared/mcp-config";
import { isRecord } from "@tandoor/shared/validation";
import type { WorkerScope } from "@tandoor/shared/scope";
import { privateChatForWorker } from "./destination.js";
import type { SignInRetryResult } from "@tandoor/shared/sign-in-retry";
import type { BrowserService } from "../browser/browser-service.js";
import type { GatewayWorkStore } from "../gateway-work-store.js";
import type { TelegramSignInRecovery } from "./sign-in-recovery.js";
import type { TelegramUI } from "./ui.js";

const RetryReceipt = defineDocFamily<{ presented: boolean; retried?: string[] }, null>({
  kind: "tandoor.sign-in-retry-receipt",
  version: 1, family: true, scope: "session", initial: () => ({ presented: false }),
  checkpointWhen: () => false,
});

function key(owner: string, task: string): string { return `${owner}:${task}`; }

export async function retryHasPrompt(reader: DocumentReader, owner: string, task: string): Promise<boolean> {
  return (await reader.snapshot(RetryReceipt, key(owner, task), BACKGROUND_CONTEXT))?.presented ?? false;
}

/** The model interprets the request; only the gateway can select and reissue an owned sign-in. */
export class TelegramSignInRetry {
  constructor(
    private readonly ui: TelegramUI,
    private readonly store: GatewayWorkStore,
    private readonly recovery: TelegramSignInRecovery,
    private readonly browser?: BrowserService,
  ) {}

  /** The sign-in button is the user-facing reply to this request, so the bot's own text is not sent. */
  async recordPrompt(owner: string, task: string, retriedTarget?: string): Promise<void> {
    await this.store.harness.commit(async (tx) => {
      const receipt = await tx.doc(RetryReceipt, key(owner, task), null);
      receipt.presented = true;
      if (retriedTarget) receipt.retried = [...(receipt.retried ?? []), retriedTarget.toLowerCase()];
    }, BACKGROUND_CONTEXT);
  }

  /** Other tools' buttons for the same request do not count: they were for something else. */
  private async alreadyRetried(owner: string, task: string, target: string | undefined): Promise<boolean> {
    const retried = (await this.store.harness.snapshot(RetryReceipt, key(owner, task), BACKGROUND_CONTEXT))?.retried ?? [];
    return target ? retried.includes(target) : retried.length > 0;
  }

  async execute(scope: WorkerScope, request: IntegrationInput, signal: AbortSignal): Promise<string> {
    const owner = scope.id;
    const identity = privateChatForWorker(scope, request.conversationKey);
    if (!identity || request.actorId !== owner || !this.ui.isAllowed(identity)) {
      throw new Error("Sign-in retry is only available in your authorized private chat.");
    }
    const userId = identity.senderId;
    const input = request.payload;
    if (!isRecord(input) || typeof input.task !== "string" || input.task.length > 180 ||
        !input.task.startsWith(`telegram:${owner}:`) || (input.action !== "list" && input.action !== "retry") ||
        (input.target !== undefined && (typeof input.target !== "string" || input.target.length > 253))) {
      throw new Error("Invalid sign-in retry request.");
    }
    const action = input.action;
    const task = input.task;
    const target = input.target?.trim().toLowerCase();
    const integrations = this.recovery.retryTargets(userId).map((target) => ({
      target, label: target === "google" ? "Google" : mcpServerDisplayName(target),
      kind: "integration" as const, state: "retryable" as const,
    }));
    const browser = this.browser;
    const websites = browser ? browser.signInRetryTargets(owner).map(({ target, state }) => ({
      target, label: target, state, kind: "website" as const, browser,
    })) : [];
    const candidates = [...integrations, ...websites];
    const targets = candidates.map(({target, label, state}) => ({target, label, state}));
    const result = (status: SignInRetryResult["status"]) => JSON.stringify({ status, targets } satisfies SignInRetryResult);
    if (action === "list") return result(targets.length ? "available" : "not_found");
    if (await this.alreadyRetried(owner, task, target)) return result("presented");
    const selected = target
      ? candidates.find((candidate) => candidate.target.toLowerCase() === target)
      : candidates.length === 1 ? candidates[0] : undefined;
    if (!selected) return result(!target && candidates.length > 1 ? "choose" : "not_found");
    if (selected.state === "pending") return result("pending");
    signal.throwIfAborted();
    const outcome = selected.kind === "website"
      ? await selected.browser.retryWebsiteForWorker(owner, selected.target)
      : await this.recovery.retry(userId, selected.target).catch(() => "unconfirmed" as const);
    if (outcome === "presented") {
      await this.recordPrompt(owner, task, selected.target);
    }
    return result(outcome);
  }
}
