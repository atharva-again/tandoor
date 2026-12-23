import type { TelegramAttachment } from "@tandoor/protocol";

export const RESPONSE_LIMITS = {
  fileBytes: 50 * 1024 * 1024,
  totalBytes: 100 * 1024 * 1024,
  fileCount: 5,
} as const;

/** JSON-safe snapshots: delivery retries never reread mutable workspace files. */
export type ResponseAttachment = { filename: string; mimeType: string; data: string };
export type ResponseButton = { type: "reply"; label: string } | { type: "url"; label: string; url: string };
export type AgentResponse = {
  text: string;
  attachments: ResponseAttachment[];
  buttons?: ResponseButton[];
  /** Compatibility with responses saved before typed buttons. */
  choices?: string[];
};

export const RESPONSE_BUTTON_LIMITS = { count: 4, label: 32, url: 2048 } as const;

export function isReplyChoices(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > RESPONSE_BUTTON_LIMITS.count) return false;
  const labels = new Set<string>();
  for (const label of value) {
    if (typeof label !== "string" || !label || label !== label.trim() || label.length > RESPONSE_BUTTON_LIMITS.label ||
      /[\p{Cc}\p{Zl}\p{Zp}]/u.test(label) || labels.has(label.toLowerCase())) return false;
    labels.add(label.toLowerCase());
  }
  return true;
}

function isResponseButton(button: unknown): button is ResponseButton {
  if (typeof button !== "object" || button === null || !("type" in button) ||
    !("label" in button) || typeof button.label !== "string") return false;
  if (button.type === "reply") return !("url" in button) || button.url === undefined;
  if (button.type !== "url" || !("url" in button) || typeof button.url !== "string" ||
    button.url.length > RESPONSE_BUTTON_LIMITS.url || !/^https?:\/\//i.test(button.url) ||
    /[\s\p{Cc}]/u.test(button.url)) return false;
  const url = URL.parse(button.url);
  return url !== null && !url.username && !url.password;
}

export function isResponseButtons(value: unknown): value is ResponseButton[] {
  return Array.isArray(value) && value.length <= RESPONSE_BUTTON_LIMITS.count &&
    value.every(isResponseButton) && isReplyChoices(value.map(({ label }) => label));
}

export function storeAttachment(file: TelegramAttachment): ResponseAttachment {
  return { filename: file.filename, mimeType: file.mimeType, data: Buffer.from(file.data).toString("base64") };
}

export function restoreAttachment(file: ResponseAttachment): TelegramAttachment {
  return { ...file, data: Buffer.from(file.data, "base64") };
}

export function isAgentResponse(value: unknown): value is AgentResponse {
  if (typeof value !== "object" || value === null || !("text" in value) ||
    typeof value.text !== "string" || !("attachments" in value) || !Array.isArray(value.attachments)) return false;
  return (!("choices" in value) || value.choices === undefined || isReplyChoices(value.choices)) &&
    (!("buttons" in value) || value.buttons === undefined || isResponseButtons(value.buttons)) &&
    value.attachments.every((file: unknown) =>
    typeof file === "object" && file !== null &&
    "filename" in file && typeof file.filename === "string" &&
    "mimeType" in file && typeof file.mimeType === "string" &&
    "data" in file && typeof file.data === "string");
}
