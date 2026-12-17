import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { BROWSER_FILE_LIMIT } from "../../shared/src/browser-contract.js";
import { safeBrowserFilename } from "../../shared/src/browser-filename.js";

export async function browserUpload(workspace: string, value: string) {
  const path = isAbsolute(value) ? relative(workspace, value) : value;
  if (isAbsolute(path) || path.split(sep).some((part) => !part || part.startsWith("."))) {
    throw new Error("Choose a regular file inside the task workspace.");
  }
  const filePath = resolve(workspace, path);
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (await realpath(`/proc/self/fd/${file.fd}`) !== filePath) {
      throw new Error("Symbolic links and external files cannot be uploaded.");
    }
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > BROWSER_FILE_LIMIT) {
      throw new Error("Uploads must be regular, non-empty files of at most 10 MiB.");
    }
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== buffer.length || (await file.stat()).size !== buffer.length) {
      throw new Error("The file changed while it was being read.");
    }
    return { name: safeBrowserFilename(path), mimeType: "application/octet-stream", buffer };
  } finally { await file.close(); }
}
