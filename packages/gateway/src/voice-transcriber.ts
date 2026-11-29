import type { WorkerScope } from "../../shared/src/scope.js";

export class VoiceTranscriptionError extends Error {}
export class VoiceTranscriptionBusy extends VoiceTranscriptionError {}
export class VoiceTranscriptionUnavailable extends VoiceTranscriptionError {}
export class VoiceTranscriptionMissing extends VoiceTranscriptionError {}

export type SttConnection = (scope: WorkerScope) => Promise<{ url: string; token: string }>;

export type SttJobStatus =
  | { state: "queued" | "running" }
  | { state: "done"; text: string }
  | { state: "failed"; error: string; retryable: boolean };

/** Durable job adapter: the gateway checkpoints the result before admitting ordinary text. */
export class VoiceTranscriber {
  constructor(private readonly connect: SttConnection) {}

  async submit(scope: WorkerScope, audio: Uint8Array, requestId: string, signal: AbortSignal): Promise<void> {
    const response = await this.request(scope, `/v1/jobs/${encodeURIComponent(requestId)}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: Buffer.from(audio),
    }, signal);
    if (!response.ok) throw await this.error(response);
  }

  async status(scope: WorkerScope, requestId: string, signal: AbortSignal): Promise<SttJobStatus> {
    const response = await this.request(scope, `/v1/jobs/${encodeURIComponent(requestId)}`, {}, signal);
    if (!response.ok) {
      if (response.status === 404) throw new VoiceTranscriptionMissing("The transcription job expired.");
      throw await this.error(response);
    }
    const payload: unknown = await response.json().catch(() => null);
    if (typeof payload !== "object" || payload === null || !("state" in payload)) {
      throw new VoiceTranscriptionError("The transcription service returned an invalid response.");
    }
    if (payload.state === "queued" || payload.state === "running") return { state: payload.state };
    if (payload.state === "done" && "text" in payload && typeof payload.text === "string") {
      return { state: "done", text: payload.text.trim() };
    }
    if (payload.state === "failed" && "error" in payload && typeof payload.error === "string" &&
      "retryable" in payload && typeof payload.retryable === "boolean") {
      return { state: "failed", error: payload.error, retryable: payload.retryable };
    }
    throw new VoiceTranscriptionError("The transcription service returned an invalid response.");
  }

  private async request(
    scope: WorkerScope,
    path: string,
    init: RequestInit,
    signal: AbortSignal,
  ): Promise<Response> {
    let connection: { url: string; token: string };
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
      if (signal.aborted) throw error;
      throw new VoiceTranscriptionUnavailable("Voice transcription is temporarily unavailable.", { cause: error });
    } finally {
      if (abortConnection) signal.removeEventListener("abort", abortConnection);
    }
    signal.throwIfAborted();
    try {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${connection.token}`);
      return await fetch(`${connection.url}${path}`, {
        ...init,
        headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new VoiceTranscriptionUnavailable("Voice transcription is temporarily unavailable.", { cause: error });
    }
  }

  private async error(response: Response): Promise<Error> {
    const payload: unknown = await response.json().catch(() => null);
    const detail = typeof payload === "object" && payload !== null && "error" in payload &&
      typeof payload.error === "string" ? payload.error : "Voice transcription failed.";
    if (response.status === 429) return new VoiceTranscriptionBusy(detail);
    if (response.status >= 500) return new VoiceTranscriptionUnavailable(detail);
    return new VoiceTranscriptionError(detail);
  }
}
