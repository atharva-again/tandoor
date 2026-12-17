export const SIGN_IN_RETRY_OPERATION = "retry_sign_in";

export type SignInRetryTarget = { target: string; label: string; state: "retryable" | "pending" };
export type SignInRetryResult = {
  status: "available" | "choose" | "not_found" | "not_sent" | "presented" | "unconfirmed" | "pending";
  targets: SignInRetryTarget[];
};

export function parseSignInRetryResult(value: unknown): SignInRetryResult {
  if (!value || typeof value !== "object" || !("status" in value) || !("targets" in value) ||
      !["available", "choose", "not_found", "not_sent", "presented", "unconfirmed", "pending"].some((status) => status === value.status) ||
      !Array.isArray(value.targets) || !value.targets.every((entry: unknown) => entry && typeof entry === "object" &&
        "target" in entry && typeof entry.target === "string" && "label" in entry && typeof entry.label === "string" &&
        "state" in entry && (entry.state === "retryable" || entry.state === "pending"))) {
    throw new Error("Invalid sign-in retry result.");
  }
  return value as SignInRetryResult;
}
