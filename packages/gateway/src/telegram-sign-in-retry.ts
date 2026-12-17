import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDocFamily } from "@earendil-works/pi-durable";
import type { IntegrationRequest } from "../../shared/src/grpc.js";
import { MCP_SIGN_IN_NAMES } from "../../shared/src/mcp-config.js";
import { isRecord } from "../../shared/src/schedule-model.js";
import { conversationKey, type WorkerScope } from "../../shared/src/scope.js";
import type { SignInRetryResult } from "../../shared/src/sign-in-retry.js";
import type { BrowserService } from "./browser-service.js";
import type { GatewayWorkStore } from "./gateway-work-store.js";
import type { TelegramSignInRecovery } from "./telegram-sign-in-recovery.js";
import type { TelegramUI } from "./telegram-ui.js";

const RetryReceipt = defineDocFamily<{ presented: boolean }, null>({
  kind: "tandoor.sign-in-retry-receipt",
  version: 1, family: true, scope: "session", initial: () => ({ presented: false }),
  checkpointWhen: () => false,
});

function key(owner: string, task: string): string { return `${owner}:${task}`; }

/** The model interprets the request; only the gateway can select and reissue an owned sign-in. */
export class TelegramSignInRetry {
  constructor(
    private readonly ui: TelegramUI,
    private readonly store: GatewayWorkStore,
    private readonly recovery: TelegramSignInRecovery,
    private readonly browser?: BrowserService,
  ) {}

  async hasPrompt(owner: string, task: string): Promise<boolean> {
    return (await this.store.harness.snapshot(RetryReceipt, key(owner, task), BACKGROUND_CONTEXT))?.presented ?? false;
  }

  async execute(scope: WorkerScope, request: IntegrationRequest, signal: AbortSignal): Promise<string> {
    const owner = scope.id;
    const userId = Number(owner);
    const identity = { chatId: userId, senderId: userId, chatType: "private" as const };
    if (!Number.isSafeInteger(userId) || userId <= 0 || String(userId) !== owner ||
        request.actorId !== owner || request.conversationKey !== conversationKey(identity) || !this.ui.isAllowed(identity)) {
      throw new Error("Sign-in retry is only available in your authorized private chat.");
    }
    const input: unknown = JSON.parse(request.payloadJson);
    if (!isRecord(input) || typeof input.task !== "string" || input.task.length > 180 ||
        !input.task.startsWith(`telegram:${owner}:`) || (input.action !== "list" && input.action !== "retry") ||
        (input.target !== undefined && (typeof input.target !== "string" || input.target.length > 253))) {
      throw new Error("Invalid sign-in retry request.");
    }
    const action = input.action;
    const task = input.task;
    const target = input.target?.trim().toLowerCase();
    const integrations = this.recovery.retryTargets(userId).map((target) => ({
      target, label: target === "google" ? "Google" : MCP_SIGN_IN_NAMES[target],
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
    if (await this.hasPrompt(owner, task)) return result("presented");
    const selected = target ? candidates.find((candidate) => candidate.target === target) : candidates.length === 1 ? candidates[0] : undefined;
    if (!selected) return result(!target && candidates.length > 1 ? "choose" : "not_found");
    if (selected.state === "pending") return result("pending");
    signal.throwIfAborted();
    const outcome = selected.kind === "website"
      ? await selected.browser.retryWebsiteForWorker(owner, selected.target)
      : await this.recovery.retry(userId, selected.target).catch(() => "unconfirmed" as const);
    if (outcome === "presented") {
      // The button is the user-facing reply to this retry request.
      await this.store.harness.commit(async (tx) => {
        (await tx.doc(RetryReceipt, key(owner, task), null)).presented = true;
      }, BACKGROUND_CONTEXT);
    }
    return result(outcome);
  }
}
