import { basename } from "node:path";

export function safeBrowserFilename(value: string): string {
  const name = basename(value).normalize("NFKC").replace(/[^a-zA-Z0-9_. -]/g, "_").replace(/^[. ]+/, "").slice(0, 100);
  return name || "browser-file";
}
