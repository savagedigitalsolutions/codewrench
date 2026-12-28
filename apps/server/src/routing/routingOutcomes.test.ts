import { expect, it } from "vite-plus/test";
import { deriveAttemptOutcome, isSignInFailureCode } from "./routingOutcomes.ts";

const failed = (failureClass: string | null, failureCode: string | null) =>
  deriveAttemptOutcome({ status: "failed", failureClass, failureCode });

it("counts a Claude sign-in that expired as a sign-in failure, not an infrastructure one", () => {
  expect(failed("permission_error", "claude_access_denied")).toBe("auth_failure");
  expect(failed("provider_error", "api_error_401")).toBe("auth_failure");
  expect(isSignInFailureCode("claude_access_denied")).toBe(true);
});

it("counts repeated_tool_call as a task quality failure, not an infrastructure failure", () => {
  expect(failed("provider_error", "repeated_tool_call")).toBe("task_quality_failure");
  expect(failed("unknown", "repeated_tool_call")).toBe("task_quality_failure");
});

it("keeps other refusals and plain errors where they were", () => {
  expect(failed("permission_error", "tool_denied")).toBe("infrastructure_failure");
  expect(failed("provider_error", "api_error_400")).toBe("infrastructure_failure");
  expect(failed("usage_limit", "paid_spend_limit")).toBe("quota_failure");
  expect(failed(null, null)).toBe("unknown");
  expect(isSignInFailureCode(null)).toBe(false);
  expect(isSignInFailureCode("api_error_400")).toBe(false);
});

it("reads finished and stopped turns from their status alone", () => {
  expect(
    deriveAttemptOutcome({
      status: "completed",
      failureClass: null,
      failureCode: "claude_access_denied",
    }),
  ).toBe("provider_completion");
  expect(
    deriveAttemptOutcome({ status: "interrupted", failureClass: null, failureCode: null }),
  ).toBe("cancellation");
});
