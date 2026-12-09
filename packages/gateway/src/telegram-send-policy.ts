import { GrammyError } from "grammy";
import { AbortController, type AbortSignal as TelegramSignal } from "abort-controller";

export const TELEGRAM_UPLOAD_TIMEOUT_MS = 90_000;

type DeliveryFailure =
  | { kind: "retry"; minimumDelayMs?: number }
  | { kind: "unreachable" }
  | { kind: "rejected" }
  | { kind: "unconfirmed" };

export function deliveryRetryDelay(attempt: number, minimumDelayMs = 0): number {
  return Math.max(Math.min(60 * 60_000, 1_000 * 2 ** Math.min(attempt, 12)), minimumDelayMs);
}

export async function withTelegramDeadline<T>(
  send: (signal: TelegramSignal) => Promise<T>, signal?: AbortSignal, ms = 8_000,
): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, ms);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await send(controller.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

export function telegramBadRequest(error: unknown, description: RegExp): boolean {
  return error instanceof GrammyError && error.error_code === 400 && description.test(error.description);
}

export const formatRejected = /(?:can't|cannot|failed to|could not) parse|unsupported (?:markup|markdown|rich (?:message|text|block))|rich (?:message|text|block) (?:is )?invalid/i;
export const mediaRejected = /invalid (?:photo|image|animation)|(?:photo|image|animation|video).*(?:invalid|unsupported|required|dimensions|format|too (?:big|small|large))|IMAGE_PROCESS_FAILED|PHOTO_INVALID_DIMENSIONS|MEDIA_EMPTY|WRONG_FILE_TYPE/i;
export const messageNotModified = /message is not modified/i;
export const messageNotEditable = /message to edit not found|message (?:can't|can not) be edited/i;

export function classifyTelegramSendFailure(error: unknown): DeliveryFailure {
  // An HTTP/network failure may have happened after Telegram accepted the send.
  if (!(error instanceof GrammyError)) return { kind: "unconfirmed" };
  const { error_code: code, description, parameters } = error;
  if (code === 429) return { kind: "retry", minimumDelayMs: (parameters.retry_after ?? 0) * 1_000 };
  if (code === 408 || code >= 500) return { kind: "unconfirmed" };
  if (code === 403 || /chat not found|bot was blocked|user is deactivated|can't initiate conversation/i.test(description)) {
    return { kind: "unreachable" };
  }
  return { kind: "rejected" };
}

export async function sendTelegram(
  runtime: { signal: AbortSignal; report(error: unknown): void },
  send: (signal: TelegramSignal) => Promise<unknown>,
  timeout = TELEGRAM_UPLOAD_TIMEOUT_MS,
): Promise<DeliveryFailure | { kind: "sent" }> {
  try {
    await withTelegramDeadline(send, runtime.signal, timeout);
    return { kind: "sent" };
  } catch (error) {
    runtime.signal.throwIfAborted();
    runtime.report(error);
    return classifyTelegramSendFailure(error);
  }
}

/** A restart after intent must be treated as an ambiguous send, never as permission to replay. */
export async function sendTelegramOnce(
  runtime: { signal: AbortSignal; report(error: unknown): void },
  recordIntent: () => Promise<void>,
  send: (signal: TelegramSignal) => Promise<unknown>,
  remaining: () => number = () => TELEGRAM_UPLOAD_TIMEOUT_MS,
): Promise<DeliveryFailure | { kind: "sent" | "expired" }> {
  if (remaining() <= 0) return { kind: "expired" };
  await recordIntent();
  const timeout = Math.min(TELEGRAM_UPLOAD_TIMEOUT_MS, remaining());
  if (timeout <= 0) return { kind: "expired" };
  return sendTelegram(runtime, send, timeout);
}
