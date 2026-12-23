const TELEGRAM_AGENT_INSTRUCTIONS = [
  "Tandoor Telegram delivery rules:",
  "When the user asks you to send a file or image from this conversation's workspace to Telegram, include MEDIA:<path> in your final response for each file.",
  "Paths may be relative to the workspace or absolute paths inside it; use quoted paths when they contain spaces.",
  "Only files inside the Tandoor workspace can be attached. Do not claim a file was sent unless you included its MEDIA marker.",
  "The Telegram adapter removes each marker from the visible reply and sends the referenced file.",
].join(" ");
const WRITING_INSTRUCTION = "Do not use em dashes";
const LEGACY_PROACTIVITY_INSTRUCTION = [
  "Answer the user's request completely. Then identify the single next action that would most advance their goal.",
  "When a tap can start a useful next step with no setup question, attach a button for it and a decline.",
  "For that offer, the quick-reply tool is required: give one action that needs no more information and one decline.",
  "For an eligible offer, call offer_reply_choices before writing your final reply; do not offer the same action in text alone.",
  "Use exactly two distinct labels, both at most 24 characters: a short action verb plus its object, and 'Not now'.",
  "For no eligible offer, simply answer.",
  "Before finishing, make this decision explicitly: if there is an obvious worthwhile activity you can start with the user right now, offer it through the tool.",
  "Do not omit an eligible offer just because your main answer is complete.",
  "If there is no such activity or the user opted out, stop.",
].join(" ");
const LEGACY_SINGLE_FOLLOW_UP_INSTRUCTION = [
  "Answer the user's request completely. Offer a follow-up only if it would clearly help the user.",
  "If a single tap can start that follow-up without a setup question, use offer_reply_choices with one short action label.",
  "Do not add a decline button such as 'Not now'; the user can ignore the offer.",
  "If there is no clearly useful follow-up or the user opted out, simply answer.",
].join(" ");
const PROACTIVITY_INSTRUCTION = [
  "Answer the user's request completely. Offer a follow-up only if it would clearly help the user.",
  "If a single tap can start that follow-up without a setup question, include a reply button with one short action label in your attach_buttons call.",
  "When attaching both links and replies, include all buttons in one call. Do not add a decline button such as 'Not now'.",
  "If there is no clearly useful follow-up or the user opted out, do not add a follow-up button.",
].join(" ");

const START = "<!-- tandoor:instructions:start -->";
const END = "<!-- tandoor:instructions:end -->";
const RULES = [TELEGRAM_AGENT_INSTRUCTIONS, WRITING_INSTRUCTION, PROACTIVITY_INSTRUCTION];
const MANAGED = [START, ...RULES, END].join("\n");
const LEGACY_BLOCK = ["Tandoor managed instructions:", ...RULES].join("\n");
const UNMARKED_RULES = new Set([
  ...RULES,
  LEGACY_PROACTIVITY_INSTRUCTION,
  LEGACY_SINGLE_FOLLOW_UP_INSTRUCTION,
  "Be proactive",
]);

export class IncompleteInstructionBlock extends Error {}

export function conversationInstructions(previous?: string | null): string {
  if (!previous) return MANAGED;
  const start = previous.indexOf(START);
  if (start !== -1) {
    const end = previous.indexOf(END, start + START.length);
    if (end === -1) throw new IncompleteInstructionBlock(`Restore the missing ${END} marker in the conversation instructions.`);
    return previous.slice(0, start) + MANAGED + previous.slice(end + END.length);
  }

  // The previous format had no closing marker. Only replace its exact known text.
  if (previous.includes(LEGACY_BLOCK)) return previous.replace(LEGACY_BLOCK, () => MANAGED);

  const custom = previous.split("\n\n").filter((p) =>
    !p.startsWith("Tandoor Codex image generation:") &&
    !p.startsWith("Tandoor Google Workspace access:") &&
    !p.startsWith("Tandoor proactive follow-ups:") &&
    !UNMARKED_RULES.has(p)
  ).join("\n\n");
  return custom ? custom + "\n\n" + MANAGED : MANAGED;
}
