import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Podman } from "../workers/podman.js";
import { VoiceServiceNotConfigured } from "./voice-service-connection.js";

export async function prepareSarvamSecret(podman: Podman, serviceName: string, keyFile: string) {
  let key: string;
  try {
    const file = await open(keyFile, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 4096) throw new Error("Invalid key file.");
      key = (await file.readFile("utf8")).trim();
    } finally {
      await file.close();
    }
  } catch {
    throw new VoiceServiceNotConfigured("The Sarvam API key file must be a readable file containing one API key.");
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new VoiceServiceNotConfigured("The Sarvam API key file must contain a single API key.");
  }

  const prefix = `tandoor-sarvam-${serviceName}-`;
  const fingerprint = createHash("sha256").update(key).digest("hex").slice(0, 24);
  const name = `${prefix}${fingerprint}`;
  await podman.run(["secret", "create", "--ignore", name, "-"], key);

  return {
    mount: `${name},target=tandoor-sarvam-api-key,uid=1000,gid=1000,mode=0400`,
    async retirePrevious() {
      const names = await podman.run(["secret", "ls", "--format", "{{.Name}}"]);
      const obsolete = names.split(/\s+/).filter((candidate) =>
        candidate !== name && candidate.startsWith(prefix) && /^[a-f0-9]{24}$/.test(candidate.slice(prefix.length)));
      if (obsolete.length) await podman.run(["secret", "rm", ...obsolete]);
    },
  };
}
