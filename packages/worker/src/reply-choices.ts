import { defineTool, ToolResultEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";
import { isReplyChoices, REPLY_CHOICE_LIMITS } from "../../shared/src/agent-response.js";

const name = "offer_reply_choices";

export const offerReplyChoices = defineTool({
  name,
  description: [
    "Optionally attach quick-reply buttons to your next Telegram answer. Use only when two to four useful choices make answering easier than typing.",
    "For example, if a user wants a daily brief and needs to pick a time, offer a couple of suitable times and let them type any other time.",
    "Write the question in your normal final answer and make it clear they can type a different answer. Don't add an Other button.",
    "A tap sends the visible label as the user's answer, with the original question for context. A tap is not a direct tool call or blanket permission.",
    "Use only for choices relevant to the final answer. Pass an empty list to clear an earlier offer in this run.",
  ].join(" "),
  parameters: obj({
    choices: arr(str({ minLength: 1, maxLength: REPLY_CHOICE_LIMITS.label }), {
      maxItems: REPLY_CHOICE_LIMITS.count, description: "Visible answers, e.g. ['10:00 AM', '11:00 AM'].",
    }),
  }),
  replay: "safe",
  executionMode: "sequential",
  async execute(args) {
    const choices = args.choices.map((label) => label.trim());
    if (choices.length && !isReplyChoices(choices)) {
      return { isError: true, output: [{ type: "text", text: "Use two to four distinct, single-line choices, or an empty list to clear them." }] };
    }
    return {
      details: { choices },
      output: [{ type: "text", text: choices.length ? "Choices ready. Write the question in your final answer." : "Choices cleared." }],
    };
  },
});

/** Undefined means no successful call on this entry; an empty list explicitly clears the offer. */
export function choicesFromEntry(entry: EntryRecord): string[] | undefined {
  const result = entry.model?.[0];
  if (!ToolResultEntry.is(entry) || result?.role !== "toolResult" || result.toolName !== name || result.isError) return;
  const details = result.details;
  if (typeof details !== "object" || details === null || !("choices" in details)) return;
  if (Array.isArray(details.choices) && details.choices.length === 0) return [];
  if (isReplyChoices(details.choices)) return details.choices;
}
