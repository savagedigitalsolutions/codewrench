import { AGENT_BRIEF_TASK_ID } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { briefLines, latestBrief, type BriefMessage } from "./agentBrief.logic";
import { briefFromDraft, briefToDraft, checkInFromDraft } from "./agentUpdatesSettings.logic";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const message = (overrides: Partial<BriefMessage>): BriefMessage => ({
  role: "assistant",
  runId: null,
  text: "",
  streaming: false,
  createdAt: at("2026-10-24T12:00:00.000Z"),
  ...overrides,
});

describe("latestBrief", () => {
  it("finds the newest finished answer to the brief's own request", () => {
    const messages = [
      message({ role: "user", runId: "run-1", scheduledTaskId: AGENT_BRIEF_TASK_ID, text: "x" }),
      message({ runId: "run-1", text: "Old brief", createdAt: at("2026-10-23T08:01:00.000Z") }),
      message({ role: "user", runId: "run-2", text: "Pull them." }),
      message({ runId: "run-2", text: "Done." }),
      message({ role: "user", runId: "run-3", scheduledTaskId: AGENT_BRIEF_TASK_ID, text: "x" }),
      message({ runId: "run-3", text: "  New brief  ", createdAt: at("2026-10-24T08:01:00.000Z") }),
    ];
    expect(latestBrief(messages)).toEqual({
      runId: "run-3",
      text: "New brief",
      at: "2026-10-24T08:01:00.000Z",
    });
  });

  it("keeps showing the last brief while today's is still being written", () => {
    const messages = [
      message({ role: "user", runId: "run-1", scheduledTaskId: AGENT_BRIEF_TASK_ID }),
      message({ runId: "run-1", text: "Yesterday" }),
      message({ role: "user", runId: "run-2", scheduledTaskId: AGENT_BRIEF_TASK_ID }),
      message({ runId: "run-2", text: "Tod", streaming: true }),
    ];
    expect(latestBrief(messages)?.text).toBe("Yesterday");
  });

  it("ignores answers to anything else", () => {
    expect(
      latestBrief([message({ role: "user", runId: "r" }), message({ runId: "r", text: "Hi" })]),
    ).toBeNull();
  });
});

describe("briefLines", () => {
  it("splits each line into its task and the rest, without list marks or bold", () => {
    expect(
      briefLines(
        [
          "- **SEO plan**: Rank check ran. Report is ready. Needs your OK on 3 links.",
          "",
          "2. Inbox: Nothing new.",
          "Everything else is quiet: no failures since yesterday and nothing scheduled today, so there is nothing to report.",
        ].join("\n"),
      ),
    ).toEqual([
      { task: "SEO plan", text: "Rank check ran. Report is ready. Needs your OK on 3 links." },
      { task: "Inbox", text: "Nothing new." },
      {
        task: "Everything else is quiet",
        text: "no failures since yesterday and nothing scheduled today, so there is nothing to report.",
      },
    ]);
  });
});

describe("brief and check-in drafts", () => {
  it("round-trips the brief's time and days, every day as an empty list", () => {
    const draft = briefToDraft({
      enabled: false,
      timeOfDay: "08:00",
      weekdays: [1, 2, 3, 4, 5],
      notifyNeedsYou: true,
      notifyDone: false,
      notifyFailed: true,
      alertIntervalMinutes: 30,
      goalCheckIn: { type: "fixed_time", timeOfDay: "09:00" },
    });
    expect(briefFromDraft(draft)).toEqual({ timeOfDay: "08:00", weekdays: [1, 2, 3, 4, 5] });
    expect(briefFromDraft({ ...draft, weekdays: new Set([0, 1, 2, 3, 4, 5, 6]) })).toEqual({
      timeOfDay: "08:00",
      weekdays: [],
    });
    expect(briefFromDraft({ ...draft, timeOfDay: "" })).toBeNull();
  });

  it("saves a check-in schedule only once it is one the server accepts", () => {
    const base = {
      scheduleMode: "interval" as const,
      intervalMinutes: "0.5",
      timeOfDay: "09:00",
      weekdays: new Set([1]),
    };
    expect(checkInFromDraft(base)).toBeNull();
    expect(checkInFromDraft({ ...base, intervalMinutes: "1440" })).toEqual({
      type: "interval",
      everyMs: 86_400_000,
    });
    expect(checkInFromDraft({ ...base, scheduleMode: "fixed" })).toEqual({
      type: "fixed_time",
      timeOfDay: "09:00",
      weekdays: [1],
    });
  });
});
