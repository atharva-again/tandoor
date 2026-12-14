import { defineTool, ToolResultEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { arr, obj, oneOf, str, union } from "@earendil-works/pi-schema";
import { isReplyChoices, isResponseButtons, RESPONSE_BUTTON_LIMITS, type ResponseButton } from "../../shared/src/agent-response.js";

const name = "attach_buttons";
const label = str({ minLength: 1, maxLength: RESPONSE_BUTTON_LIMITS.label });

export const attachButtons = defineTool({
  name,
  description: [
    "Attach native buttons below your final Telegram answer. A url button opens its URL; a reply button sends its label back as the user's next reply.",
    "Include all buttons for the answer together, in display order. A later call replaces the earlier set; an empty list clears it.",
    "Write a concise final answer. Do not repeat URLs in the message when they are provided by buttons.",
    "Only offer useful actions. Do not add filler such as Other or Not now.",
  ].join(" "),
  parameters: obj({
    buttons: arr(union([
      obj({ type: oneOf(["reply"]), label }),
      obj({ type: oneOf(["url"]), label, url: str({ minLength: 1, maxLength: RESPONSE_BUTTON_LIMITS.url }) }),
    ]), { maxItems: RESPONSE_BUTTON_LIMITS.count }),
  }),
  replay: "safe",
  executionMode: "sequential",
  async execute(args) {
    const buttons = args.buttons.map((button) => ({ ...button, label: button.label.trim() }));
    if (buttons.length && !isResponseButtons(buttons)) {
      return { isError: true, output: [{ type: "text", text: "Use distinct, single-line labels and valid HTTP(S) URLs, or an empty list to clear the buttons." }] };
    }
    return {
      details: { buttons },
      output: [{ type: "text", text: buttons.length ? "Buttons attached. Write your final answer." : "Buttons cleared." }],
    };
  },
});

/** Undefined means no successful call on this entry; an empty list clears the offer. */
export function buttonsFromEntry(entry: EntryRecord): ResponseButton[] | undefined {
  const result = entry.model?.[0];
  if (!ToolResultEntry.is(entry) || result?.role !== "toolResult" || result.isError) return;
  const details = result.details;
  if (typeof details !== "object" || details === null) return;
  if (result.toolName === name && "buttons" in details) {
    if (isResponseButtons(details.buttons)) return details.buttons;
    if (Array.isArray(details.buttons) && !details.buttons.length) return [];
  }
  // A run may have written an older tool result before the worker was upgraded.
  if (result.toolName === "offer_reply_choices" && "choices" in details) {
    if (isReplyChoices(details.choices)) return details.choices.map((label) => ({ type: "reply", label }));
    if (Array.isArray(details.choices) && !details.choices.length) return [];
  }
}
