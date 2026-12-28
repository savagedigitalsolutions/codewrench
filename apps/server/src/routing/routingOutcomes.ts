import type { RoutingOutcomeCounts, RoutingOutcomeKind } from "@t3tools/contracts";

export const emptyOutcomeCounts = (): { -readonly [K in keyof RoutingOutcomeCounts]: number } => ({
  provider_completion: 0,
  verified_success: 0,
  user_correction: 0,
  cancellation: 0,
  quota_failure: 0,
  auth_failure: 0,
  infrastructure_failure: 0,
  task_quality_failure: 0,
  unknown: 0,
});

const SIGN_IN_FAILURE_CODES: ReadonlySet<string> = new Set([
  "authentication_failed",
  "unauthorized",
  "invalid_api_key",
  "401",
  "api_error_401",
  // Claude: an expired sign-in that could not refresh, a disabled subscription, a refused API key.
  "claude_access_denied",
]);

const TASK_QUALITY_FAILURE_CODES: ReadonlySet<string> = new Set(["repeated_tool_call"]);

/** The provider refused the account or key itself; another turn on it fails the same way. */
export const isSignInFailureCode = (code: string | null | undefined): boolean =>
  code != null && SIGN_IN_FAILURE_CODES.has(code);

/** Only structured terminal evidence is used, never prose, overrides or generic failure. */
export function deriveAttemptOutcome(input: {
  readonly status: string;
  readonly failureClass: string | null;
  readonly failureCode: string | null;
}): RoutingOutcomeKind {
  if (input.status === "completed") return "provider_completion";
  if (
    input.status === "cancelled" ||
    input.status === "interrupted" ||
    input.status === "superseded"
  ) {
    return "cancellation";
  }
  if (input.status !== "failed") return "unknown";
  if (input.failureClass === "usage_limit") return "quota_failure";
  if (isSignInFailureCode(input.failureCode)) return "auth_failure";
  if (input.failureCode != null && TASK_QUALITY_FAILURE_CODES.has(input.failureCode)) {
    return "task_quality_failure";
  }
  if (
    ["transport_error", "provider_error", "permission_error", "validation_error"].includes(
      input.failureClass ?? "",
    )
  ) {
    return "infrastructure_failure";
  }
  return "unknown";
}
