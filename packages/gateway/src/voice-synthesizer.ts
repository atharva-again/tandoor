import type { WorkerScope } from "../../shared/src/scope.js";
import { VoiceJobClient, VoiceJobError, VoiceJobUnavailable } from "./voice-job-client.js";
import type { VoiceServiceConnection } from "./voice-service-connection.js";

export function createVoiceSynthesizer(connect: VoiceServiceConnection) {
  const jobs = new VoiceJobClient<string, null>(connect, {
    contentType: "text/plain; charset=utf-8",
    encode(text) {
      if (!text.trim()) throw new VoiceJobError("The reply contains no speakable text.");
      return text;
    },
    result: () => null, // Polling establishes readiness; only the upload task downloads the file.
  });
  return {
    advance: jobs.advance.bind(jobs),
    async readAudio(scope: WorkerScope, requestId: string, signal: AbortSignal): Promise<Buffer> {
      const response = await jobs.readResult(scope, requestId, signal);
      if (response.headers.get("content-type") !== "audio/ogg") {
        await response.body?.cancel().catch(() => undefined);
        throw new VoiceJobError("The voice service returned an invalid audio format.");
      }
      const audio = await response.arrayBuffer().catch((error: unknown) => {
        throw new VoiceJobUnavailable("Could not read the synthesized audio.", { cause: error });
      });
      if (audio.byteLength === 0) throw new VoiceJobError("The synthesized audio is empty.");
      return Buffer.from(audio);
    },
  };
}

export type VoiceSynthesizer = ReturnType<typeof createVoiceSynthesizer>;
