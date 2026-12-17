import { BROWSER_SIGN_IN_PURPOSE_LIMIT } from "../../shared/src/browser-contract.js";

/** The model can describe the task, not the sign-in destination or security instructions. */
export function browserSignInCopy(host: string, purpose: unknown): string {
  const goal = typeof purpose === "string" && purpose.length <= BROWSER_SIGN_IN_PURPOSE_LIMIT
    ? purpose.trim().replace(/ +/g, " ") : "";
  const safeGoal = /^(access|check|complete|download|edit|export|fetch|fill|find|get|look up|manage|open|read|retrieve|review|search|see|select|send|submit|update|upload|verify|view) [\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} '’-]*$/iu.test(goal) &&
    !/[\p{C}]|\b(passwords?|passcodes?|credentials?|secrets?|tokens?|verification codes?|otp|telegram|kernel)\b|\b(?:and|then)\s+(?:click|enter|paste|type|visit)\b/iu.test(goal);
  return [
    `Sign in to ${host}`,
    safeGoal ? `I need you to sign in before I can ${goal[0]!.toLowerCase()}${goal.slice(1)}.`
      : "This site requires you to sign in to use your account.",
    "Enter the username or email and password you normally use for this site in the sign-in form, not in chat.",
    "When sign-in is complete, return to Telegram and tell me what to do next.",
    "You’ll usually only need to do this once. Your login details are encrypted when saved, so Tandoor can sign you back in when possible.",
  ].join("\n\n");
}
