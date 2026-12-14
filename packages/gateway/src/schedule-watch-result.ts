import { createHash } from "node:crypto";
import { isRecord } from "../../shared/src/schedule-model.js";
import type { ResponseAttachment } from "../../shared/src/agent-response.js";

type WatchFinding = { key: string; text: string };
export type WatchCheck = { complete: boolean; findings: WatchFinding[] };
export type WatchExecution = { status: "checked"; check: WatchCheck; attachments: ResponseAttachment[] };
export const incompleteWatch: WatchExecution = {
  status: "checked", check: { complete: false, findings: [] }, attachments: [],
};

function boundedString(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const text = value.trim();
  return text && text.length <= 256 ? text : undefined;
}

function findingKey(item: Record<string, unknown>): string | undefined {
  if ("identity" in item) {
    const identity = item.identity;
    if (!isRecord(identity)) return;
    const source = boundedString(identity.source)?.toLowerCase();
    const id = boundedString(identity.id);
    const revision = identity.revision === undefined ? "" : boundedString(identity.revision);
    if (!source || !id || revision === undefined) return;
    // Canonical tuple; don't case-fold provider IDs or combine them with a
    // model-generated description. A new revision is a new finding.
    return JSON.stringify([source, id, revision]);
  }
  const key = boundedString(item.key);
  return key?.normalize("NFKC").replace(/\s+/gu, " ").toLowerCase();
}

function isEmptyStatus(text: string): boolean {
  return /^(?:no (?:change|changes|news|new findings|updates)|nothing to (?:report|flag))[.!]?$/iu.test(text) ||
    (/^no changes?:\s/iu.test(text) && !/\b(?:but|except|however|nevertheless|although)\b/iu.test(text));
}

export function parseWatchCheck(text: string): WatchCheck | undefined {
  const body = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i, "$1");
  // Compatibility with an occurrence admitted before the structured format was deployed.
  if (body === "[NO_REPORT]") return { complete: true, findings: [] };
  if (body === "[CHECK_FAILED]") return { complete: false, findings: [] };
  let value: unknown;
  try { value = JSON.parse(body); }
  catch { return; }
  if (!isRecord(value) || typeof value.complete !== "boolean" ||
    !Array.isArray(value.findings) || value.findings.length > 20) return;
  const findings = new Map<string, WatchFinding>();
  for (const item of value.findings) {
    if (!isRecord(item) || typeof item.text !== "string") return;
    const text = item.text.trim();
    if (!text || text.length > 2000) return;
    if (item.kind === "unchanged" || isEmptyStatus(text)) continue;
    if (item.kind !== undefined && item.kind !== "match" && item.kind !== "change") return;
    const key = findingKey(item);
    if (!key) return;
    const hash = createHash("sha256").update(key).digest("hex");
    if (!findings.has(hash)) findings.set(hash, { key: hash, text });
  }
  return { complete: value.complete, findings: [...findings.values()] };
}

export function watchRunInstructions(baseline: boolean): string {
  return [
    "This is an automated scheduled watch. Do the requested checks now.",
    "Return only a JSON object of this shape: {\"complete\":true,\"findings\":[{\"kind\":\"match\",\"identity\":{\"source\":\"stable source name or host\",\"id\":\"verbatim source item ID\",\"revision\":\"verbatim source revision if available\"},\"text\":\"short user-facing update with relevant evidence or links\"}]}.",
    "Each finding must satisfy the user's alert condition. Use kind match for a verified match and change for a verified relevant change. A status with no match, an unchanged item on a changes-only watch, or a change outside scope is not a finding. Do not add a finding just to confirm that you checked. If nothing qualifies, return an empty findings array.",
    "Set complete to false if any required source could not be verified, but still include independently verified findings that qualify. A timeout, sign-in wall, or unknown status does not verify an alert condition.",
    "If a source supplies an item ID, use identity and copy the item ID and, when supplied, its revision exactly into their separate fields. A numeric revision is copied as a string. Omit revision only if the source did not supply one. Do not combine an ID and revision or replace them with a title. Keep source stable. If there is no source ID, omit identity and supply a stable key instead. Never include the check time in an identity or key.",
    "Use at most 20 findings. Keep each identity field or fallback key at most 256 characters and each text at most 2000 characters.",
    baseline ? "This is the baseline check for a changes-only watch. As the sole exception, include the current relevant items as kind match with stable identifiers so the scheduler can record them without notifying. Do not label existing state a change." : "",
    "Do not change schedules during this run. The scheduler handles alert delivery and stopping a watch.",
  ].filter(Boolean).join(" ");
}
