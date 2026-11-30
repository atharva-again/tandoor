import type { WorkerScope } from "../../shared/src/scope.js";
import { VoiceServiceNotConfigured, type VoiceEndpointLease, type VoiceServiceConnection } from "./voice-service-connection.js";

export class VoiceJobError extends Error {}
class VoiceJobBusy extends VoiceJobError {}
export class VoiceJobUnavailable extends VoiceJobError {}
class VoiceJobMissing extends VoiceJobError {}

export function isRetryableVoiceError(error: unknown): boolean {
  return error instanceof VoiceJobUnavailable || error instanceof VoiceJobBusy;
}

export type VoiceJobOperation = "submit" | "poll";
type VoiceJob = { scope: WorkerScope; requestId: string; deadlineAt: number };
type JobStatus<Result> =
  | { state: "queued" | "running" }
  | { state: "failed"; error: string; retryable: boolean }
  | { state: "done"; result: Result };
type JobStep<Result> =
  | { kind: "retry"; operation: VoiceJobOperation; at: number }
  | { kind: "failed"; error: unknown }
  | { kind: "done"; result: Result };

export class VoiceJobClient<Input, Result> {
  constructor(
    private readonly connect: VoiceServiceConnection,
    private readonly codec: {
      contentType: string;
      encode(input: Input): NonNullable<RequestInit["body"]>;
      result(envelope: object): Result;
    },
  ) {}

  /** Perform one resumable job step. Only the caller decides how to persist the result. */
  async advance(
    job: VoiceJob, operation: VoiceJobOperation, input: () => Input | Promise<Input>,
    clock: { now(): number; signal: AbortSignal },
  ): Promise<JobStep<Result>> {
    const expired = () => ({ kind: "failed", error: new VoiceJobError("The voice job timed out.") } as const);
    const retry = (next: VoiceJobOperation): JobStep<Result> => {
      const now = clock.now();
      return now >= job.deadlineAt ? expired()
        : { kind: "retry", operation: next, at: Math.min(now + 2_000, job.deadlineAt) };
    };
    const remaining = job.deadlineAt - clock.now();
    if (remaining <= 0) return expired();
    const signal = AbortSignal.any([clock.signal, AbortSignal.timeout(remaining)]);
    const path = this.jobPath(job.requestId);
    try {
      if (operation === "submit") {
        const body = this.codec.encode(await input());
        if (clock.now() >= job.deadlineAt) return expired();
        const response = await this.request(job.scope, path, {
          method: "PUT",
          headers: {
            "content-type": this.codec.contentType,
            "x-tandoor-job-deadline-ms": String(job.deadlineAt),
          },
          body,
        }, signal);
        await response.body?.cancel().catch(() => undefined);
        return retry("poll");
      }
      const status = await this.poll(job.scope, path, signal);
      if (clock.now() >= job.deadlineAt) return expired();
      if (status.state === "done") return { kind: "done", result: status.result };
      if (status.state === "failed") {
        return status.retryable ? retry("submit") : { kind: "failed", error: new VoiceJobError(status.error) };
      }
      return retry("poll");
    } catch (error) {
      clock.signal.throwIfAborted();
      if (signal.aborted || clock.now() >= job.deadlineAt) return expired();
      if (operation === "poll" && error instanceof VoiceJobMissing) return retry("submit");
      if (isRetryableVoiceError(error)) return retry(operation);
      return { kind: "failed", error };
    }
  }

  readResult(scope: WorkerScope, requestId: string, signal: AbortSignal): Promise<Response> {
    return this.request(scope, `${this.jobPath(requestId)}/result`, {}, signal);
  }

  private async poll(scope: WorkerScope, path: string, signal: AbortSignal): Promise<JobStatus<Result>> {
    const response = await this.request(scope, path, {}, signal);
    const payload = await this.payload(response, signal);
    if (typeof payload === "object" && payload !== null && "state" in payload) {
      if (payload.state === "queued" || payload.state === "running") return { state: payload.state };
      if (payload.state === "done") {
        return { state: "done", result: this.codec.result(payload) };
      }
      if (payload.state === "failed" && "error" in payload && typeof payload.error === "string" &&
        "retryable" in payload && typeof payload.retryable === "boolean") {
        return { state: "failed", error: payload.error, retryable: payload.retryable };
      }
    }
    throw new VoiceJobError("The voice service returned an invalid job status.");
  }

  private jobPath(requestId: string): string {
    return `/v1/jobs/${encodeURIComponent(requestId)}`;
  }

  private async request(
    scope: WorkerScope,
    path: string,
    init: RequestInit,
    signal: AbortSignal,
  ): Promise<Response> {
    signal.throwIfAborted();
    let connection: VoiceEndpointLease;
    let abortConnection: (() => void) | undefined;
    try {
      connection = await Promise.race([
        this.connect(scope),
        new Promise<never>((_, reject) => {
          abortConnection = () => reject(signal.reason);
          signal.addEventListener("abort", abortConnection, { once: true });
          if (signal.aborted) abortConnection();
        }),
      ]);
    } catch (error) {
      if (signal.aborted || error instanceof VoiceServiceNotConfigured) throw error;
      throw new VoiceJobUnavailable("The voice service is temporarily unavailable.", { cause: error });
    } finally {
      if (abortConnection) signal.removeEventListener("abort", abortConnection);
    }
    signal.throwIfAborted();
    let response: Response;
    try {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${connection.token}`);
      response = await fetch(`${connection.url}${path}`, {
        ...init,
        headers,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      connection.invalidate("network");
      throw new VoiceJobUnavailable("The voice service is temporarily unavailable.", { cause: error });
    }
    if (!response.ok) {
      if (response.status === 401) connection.invalidate("authorization");
      throw await this.error(response);
    }
    return response;
  }

  private async payload(response: Response, signal: AbortSignal): Promise<unknown> {
    try {
      return await response.json();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SyntaxError) throw new VoiceJobError("The voice service returned invalid JSON.", { cause: error });
      throw new VoiceJobUnavailable("Could not read the voice service response.", { cause: error });
    }
  }

  private async error(response: Response): Promise<VoiceJobError> {
    const payload: unknown = await response.json().catch(() => null);
    const envelope = typeof payload === "object" && payload !== null ? payload : {};
    const detail = "error" in envelope && typeof envelope.error === "string" ? envelope.error : "Voice job failed.";
    if (response.status === 503 && "code" in envelope && envelope.code === "model_initialization_failed") {
      return new VoiceJobError(detail);
    }
    if (response.status === 404) return new VoiceJobMissing(detail);
    if (response.status === 429) return new VoiceJobBusy(detail);
    if (response.status === 401 || response.status >= 500) return new VoiceJobUnavailable(detail);
    return new VoiceJobError(detail);
  }
}
