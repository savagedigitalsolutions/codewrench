import { describe, expect, it } from "@effect/vitest";

import {
  escalationKind,
  isUrgentQuestion,
  isUrgentWork,
  type EscalationKind,
  type UrgencyView,
} from "./DirectorUrgency.ts";

const ask = (overrides: Partial<UrgencyView>): UrgencyView => ({
  question: "Run it again?",
  questionKind: "run_again",
  lastError: "failed",
  priority: "normal",
  sourceKey: null,
  ...overrides,
});

describe("DirectorUrgency", () => {
  it("classifies every escalation the kernel and scout make", () => {
    const cases: ReadonlyArray<[UrgencyView, EscalationKind, boolean]> = [
      [ask({ sourceKey: "lead:ann", questionKind: "confirm_done" }), "client_waiting", true],
      [
        ask({ questionKind: "allow", lastError: "Hard stop: client message." }),
        "client_waiting",
        true,
      ],
      [ask({ questionKind: "allow", lastError: "Hard stop: purchase." }), "money", true],
      [ask({ questionKind: "allow", lastError: "Hard stop: pricing billing." }), "money", true],
      [ask({ lastError: "Item budget reached." }), "money", true],
      [ask({ question: "Send the invoice to Jo now?", lastError: null }), "money", true],
      [ask({ sourceKey: "probe:portal" }), "outage", true],
      [ask({ sourceKey: "health:failure-spike:claude" }), "outage", true],
      [ask({ sourceKey: "provider:claude" }), "sign_in", true],
      [ask({ question: "Claude is signed out. Sign in again?", lastError: null }), "sign_in", true],
      [ask({ questionKind: "allow", lastError: "Hard stop: secret." }), "hard_stop_other", false],
      [
        ask({ questionKind: "allow", lastError: "Hard stop: delete data." }),
        "hard_stop_other",
        false,
      ],
      [
        ask({ question: '"Fix it" failed 3 times. Run it again, or cancel it?' }),
        "failed_repeatedly",
        false,
      ],
      [ask({ lastError: "Dependency item-1 is failed." }), "dependency_failed", false],
      [ask({ question: "Which branch should I use?", lastError: null }), "worker_question", false],
      [ask({ questionKind: "confirm_done", lastError: null }), "confirm_done", false],
      [
        ask({ questionKind: "confirm_done", lastError: "Verification timed out." }),
        "verify_timeout",
        false,
      ],
      [
        ask({
          question: '"Fix it" is stuck: pull request #4 has failing checks: ci. Run it again?',
        }),
        "pr_blocked",
        false,
      ],
      // A scout source that is not urgent by itself.
      [ask({ sourceKey: "schedule:nightly", questionKind: "confirm_done" }), "confirm_done", false],
    ];
    for (const [view, kind, urgent] of cases) {
      expect(escalationKind(view), JSON.stringify(view)).toBe(kind);
      expect(isUrgentQuestion(view), JSON.stringify(view)).toBe(urgent);
    }
  });

  it("an unknown kind waits for the digest", () => {
    const view = ask({ question: "Something new?", lastError: "a new error", questionKind: null });
    expect(escalationKind(view)).toBe("unknown");
    expect(isUrgentQuestion(view)).toBe(false);
  });

  it("urgent work is urgent priority or an urgent source", () => {
    expect(isUrgentWork({ priority: "urgent", sourceKey: null })).toBe(true);
    expect(isUrgentWork({ priority: "normal", sourceKey: "lead:ann" })).toBe(true);
    expect(isUrgentWork({ priority: "high", sourceKey: "thread:t1" })).toBe(false);
    expect(isUrgentWork({ priority: "normal" })).toBe(false);
  });
});
