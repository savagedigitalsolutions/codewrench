import { RuntimeRequestId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { signInCloseReason } from "../agents/AgentApprovals.ts";
import {
  NO_ANSWER_REASON,
  ownerDecisionText,
  staleRequestDecision,
  type StaleRequestThread,
} from "./StaleRequests.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-20T12:00:00Z");
const at = (ms: number) => DateTime.makeUnsafe(ms);

const thread = (overrides: Partial<StaleRequestThread> = {}): StaleRequestThread => ({
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("request-1"),
    kind: "user_input",
    createdAt: at(NOW - 15 * DAY),
  },
  activityRunStatus: null,
  archivedAt: null,
  latestUserMessageAt: at(NOW - 16 * DAY),
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: at(NOW - 15 * DAY),
  ...overrides,
});

const decide = (
  overrides: Partial<StaleRequestThread> = {},
  extra: Partial<{ expireAfterDays: number | null; directorAsk: boolean; hardStop: boolean }> = {},
) =>
  staleRequestDecision({
    thread: thread(overrides),
    nowMs: NOW,
    expireAfterDays: 14,
    directorAsk: false,
    hardStop: false,
    ...extra,
  });

describe("staleRequestDecision", () => {
  it("closes a question nobody answered for 14 days", () => {
    expect(decide()).toBe("close");
    expect(NO_ANSWER_REASON(14)).toBe("Closed: No Answer in 14 Days");
  });

  it("keeps a question while anything happened on the thread in the last 14 days", () => {
    expect(decide({ latestUserMessageAt: at(NOW - 13 * DAY) })).toBe("keep");
    expect(
      decide({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("request-2"),
          kind: "user_input",
          createdAt: at(NOW - 2 * DAY),
        },
      }),
    ).toBe("keep");
  });

  it("closes approvals the same way, but never tool calls or auth refreshes", () => {
    const request = (kind: NonNullable<StaleRequestThread["pendingRuntimeRequest"]>["kind"]) => ({
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("request-3"),
        kind,
        createdAt: at(NOW - 20 * DAY),
      },
    });
    expect(decide(request("command"))).toBe("close");
    expect(decide(request("dynamic_tool_call"))).toBe("keep");
    expect(decide(request("auth_refresh"))).toBe("keep");
  });

  it("never closes on a live run, a Director ask, a hard stop or an archived thread", () => {
    expect(decide({ activityRunStatus: "running" })).toBe("keep");
    expect(decide({}, { directorAsk: true })).toBe("keep");
    expect(decide({}, { hardStop: true })).toBe("keep");
    expect(decide({ archivedAt: at(NOW - DAY) })).toBe("keep");
  });

  it("follows the setting, and closes nothing when it is off", () => {
    expect(decide({}, { expireAfterDays: 30 })).toBe("keep");
    expect(decide({}, { expireAfterDays: 7 })).toBe("close");
    expect(decide({}, { expireAfterDays: null })).toBe("keep");
    expect(decide({ pendingRuntimeRequest: null })).toBe("keep");
  });
});

describe("signInCloseReason", () => {
  type Shell = NonNullable<Parameters<typeof signInCloseReason>[0]["thread"]>;
  const shell = (overrides: Partial<Shell> = {}): Shell => ({
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    activityRunStatus: null,
    latestUserMessageAt: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: at(NOW - 2 * 60 * 60 * 1000),
    latestRunCompletedAt: null,
    ...overrides,
  });
  const reason = (thread: Shell | null, askedAtMs = NOW - 60 * 60 * 1000) =>
    signInCloseReason({ thread, askedAtMs, nowMs: NOW });

  it("stays open on a thread that is still in use", () => {
    expect(reason(shell())).toBeNull();
  });

  it("closes with its thread: removed, archived or settled", () => {
    expect(reason(null)).toBe("Closed: Thread Removed");
    expect(reason(shell({ archivedAt: at(NOW) }))).toBe("Closed: Thread Archived");
    expect(reason(shell({ settledAt: at(NOW) }))).toBe("Closed: Thread Settled");
    expect(reason(shell({ settledOverride: "settled" }))).toBe("Closed: Thread Settled");
    expect(reason(shell({ settledAt: at(NOW), settledOverride: "active" }))).toBeNull();
  });

  it("closes once the thread has been idle for 24 hours, unless a run is live", () => {
    const idle = shell({ latestRunStartedAt: at(NOW - 2 * DAY) });
    expect(reason(idle, NOW - 2 * DAY)).toBe("Closed: Thread Idle for 24 Hours");
    expect(reason({ ...idle, activityRunStatus: "running" }, NOW - 2 * DAY)).toBeNull();
  });
});

describe("ownerDecisionText", () => {
  it("keeps a reprice question the Director's stop rule misses", () => {
    const text =
      "Improve Wedding Proposal Builder UX\nEstimates already sent but not signed keep the old flat price ($400 / $650). Do you still want open unsigned estimates moved to the new price? It changes saved totals on live estimates.";
    expect(ownerDecisionText(text)).toBe(true);
  });

  it("keeps client wording, deletions and secrets", () => {
    expect(ownerDecisionText("Approve this wording for the client page?")).toBe(true);
    expect(ownerDecisionText("OK to delete the old gallery folders?")).toBe(true);
    expect(ownerDecisionText("Paste the API key for the new account?")).toBe(true);
  });

  it("lets an ordinary question expire", () => {
    expect(
      ownerDecisionText(
        "Savage news watch\nPost the Gemini search reel today without a presenter, or try the presenter once more?",
      ),
    ).toBe(false);
    expect(ownerDecisionText("Which branch should the docs fix go on?")).toBe(false);
  });
});
