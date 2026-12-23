import { VoiceJobClient, VoiceJobError } from "./voice-job-client.js";
import type { VoiceServiceConnection } from "./voice-service-connection.js";

export function createVoiceTranscriber(connect: VoiceServiceConnection) {
  return new VoiceJobClient<Buffer<ArrayBuffer>, string>(connect, {
    contentType: "application/octet-stream",
    encode: (audio) => audio,
    result(envelope) {
      if ("text" in envelope && typeof envelope.text === "string") return envelope.text;
      throw new VoiceJobError("The transcription service returned no transcript.");
    },
  });
}

export type VoiceTranscriber = ReturnType<typeof createVoiceTranscriber>;
