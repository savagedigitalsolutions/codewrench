import { describe, expect, it } from "vite-plus/test";

import { threadWaitingOn, type ThreadWaitingOnInput } from "./threadWaitingOn.ts";

const options = {
  locale: "en-US",
  timeZone: "America/New_York",
  nowMs: Date.parse("2026-11-10T15:00:00.000Z"),
};
const failed = (runtime: NonNullable<ThreadWaitingOnInput["runtime"]>): ThreadWaitingOnInput => ({
  runtime: { status: "failed", ...runtime },
});

describe("threadWaitingOn", () => {
  it("says what the owner has to do first", () => {
    expect(threadWaitingOn({ hasPendingApprovals: true, hasPendingUserInput: true })).toBe(
      "Waiting for your OK",
    );
    expect(threadWaitingOn({ hasPendingUserInput: true })).toBe("Waiting for your answer");
  });

  it("says when a usage limit lifts, and whether the thread resumes by itself", () => {
    const limited = failed({
      lastErrorClass: "usage_limit",
      usageLimitResetAt: "2026-11-10T22:00:00.000Z",
    });
    expect(threadWaitingOn(limited, options)).toBe("Stopped: usage limit, back 5:00 PM");
    expect(
      threadWaitingOn(
        { ...limited, limitRecovery: { resetAt: "2026-11-10T22:00:00.000Z", autoResume: true } },
        options,
      ),
    ).toBe("Stopped: usage limit, resumes on its own 5:00 PM");
    expect(
      threadWaitingOn(
        failed({ lastErrorClass: "usage_limit", usageLimitResetAt: "2026-11-12T22:00:00.000Z" }),
        options,
      ),
    ).toBe("Stopped: usage limit, back Thu 5:00 PM");
  });

  it("drops the time once it has passed or when there is none", () => {
    expect(threadWaitingOn(failed({ lastErrorClass: "usage_limit" }), options)).toBe(
      "Stopped: usage limit",
    );
    expect(
      threadWaitingOn(
        failed({ lastErrorClass: "usage_limit", usageLimitResetAt: "2026-11-10T14:00:00.000Z" }),
        options,
      ),
    ).toBe("Stopped: usage limit");
  });

  it("names an expired sign-in from the failure code, the class or the error text", () => {
    for (const code of [
      "claude_access_denied",
      "authentication_failed",
      "unauthorized",
      "invalid_api_key",
      "401",
      "api_error_401",
    ])
      expect(
        threadWaitingOn({ ...failed({ lastErrorClass: "provider_error" }), lastErrorCode: code }),
      ).toBe("Stopped: sign-in expired");
    expect(threadWaitingOn(failed({ lastErrorClass: "permission_error" }))).toBe(
      "Stopped: sign-in expired",
    );
    expect(
      threadWaitingOn(
        failed({ lastErrorClass: "provider_error", lastError: "API error: authentication_failed" }),
      ),
    ).toBe("Stopped: sign-in expired");
    // A known code that is not about signing in wins over the class.
    expect(
      threadWaitingOn({
        ...failed({ lastErrorClass: "permission_error" }),
        lastErrorCode: "overloaded",
      }),
    ).toBe("Stopped: provider error");
  });

  it("calls any other failure a provider error", () => {
    expect(threadWaitingOn(failed({ lastErrorClass: "transport_error" }))).toBe(
      "Stopped: provider error",
    );
    expect(threadWaitingOn(failed({}))).toBe("Stopped: provider error");
  });

  it("says when the Director holds work for a free slot", () => {
    expect(threadWaitingOn({ waitingForSlot: true, runtime: { status: "queued" } })).toBe(
      "Waiting for a free slot",
    );
  });

  it("says why a run is held before it starts, and stops once it is no longer starting", () => {
    const holdReason = "Waiting for a free slot (12 running)";
    expect(threadWaitingOn({ runtime: { status: "starting", holdReason } })).toBe(holdReason);
    expect(threadWaitingOn({ runtime: { status: "starting", holdReason: null } })).toBeNull();
    // A reason left on a run that started or was cancelled is not shown.
    expect(threadWaitingOn({ runtime: { status: "running", holdReason } })).toBeNull();
    expect(threadWaitingOn({ runtime: { status: "cancelled", holdReason } })).toBeNull();
    // Your answer comes first.
    expect(
      threadWaitingOn({ hasPendingUserInput: true, runtime: { status: "starting", holdReason } }),
    ).toBe("Waiting for your answer");
  });

  it("says nothing for a working, finished or settled thread", () => {
    expect(threadWaitingOn({ runtime: { status: "running" } })).toBeNull();
    expect(threadWaitingOn({ runtime: null })).toBeNull();
    expect(threadWaitingOn({})).toBeNull();
    expect(
      threadWaitingOn({
        ...failed({ lastErrorClass: "provider_error" }),
        settledOverride: "settled",
      }),
    ).toBeNull();
  });
});
