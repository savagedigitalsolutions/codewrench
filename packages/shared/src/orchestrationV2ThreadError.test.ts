import type { OrchestrationV2Run } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resumableRun, threadFailureReason } from "./orchestrationV2ThreadError.ts";

const run = (ordinal: number, status: OrchestrationV2Run["status"]) =>
  ({
    id: `run-${ordinal}`,
    ordinal,
    status,
    startedAt: "started",
  }) as unknown as OrchestrationV2Run;

describe("resumableRun", () => {
  it("offers Continue after any failure or stop, and never past a later run", () => {
    expect(resumableRun([run(1, "failed")])?.id).toBe("run-1");
    expect(resumableRun([run(1, "interrupted")])?.id).toBe("run-1");
    expect(resumableRun([run(1, "failed"), run(2, "completed")])).toBeNull();
    // A queued follow-up has not started, so the failed run is still the one to continue.
    expect(resumableRun([run(1, "failed"), run(2, "queued")])?.id).toBe("run-1");
  });

  it("offers Continue on a run a server restart cut, but not on one someone cancelled", () => {
    const cut = { ...run(1, "cancelled"), stoppedByRestart: true } as OrchestrationV2Run;
    expect(resumableRun([cut])?.id).toBe("run-1");
    expect(resumableRun([run(1, "cancelled")])).toBeNull();
  });
});

describe("threadFailureReason", () => {
  it("names the cause in plain words", () => {
    expect(threadFailureReason("transport_error", "socket hang up").title).toBe(
      "Could not reach the provider",
    );
    expect(threadFailureReason("usage_limit", "Plan limit reached.").title).toBe(
      "Out of usage on this account",
    );
    expect(threadFailureReason(null, "Something odd").title).toBe("The run stopped with an error");
  });

  it("offers sign-in only when the error says the provider is signed out", () => {
    expect(threadFailureReason("provider_error", "Invalid API key · Please run /login")).toEqual({
      title: "The provider is signed out",
      signIn: true,
    });
    expect(threadFailureReason("unknown", "Error 401 Unauthorized").signIn).toBe(true);
    expect(threadFailureReason("provider_error", "Overloaded").signIn).toBe(false);
  });
});
