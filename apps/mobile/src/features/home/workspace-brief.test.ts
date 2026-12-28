import { describe, expect, it } from "vite-plus/test";
import { briefingGroups, briefingPeriod, activityMatches } from "./workspace-brief";
import type { TaskRow } from "../tasks/tasks.logic";
const now = new Date(2026, 11, 15, 18, 30).getTime();
const row = (fields: Partial<TaskRow["item"]>) =>
  ({ item: { title: "Review forecast", ...fields } }) as TaskRow;
describe("Phone briefing", () => {
  it("uses the local day, shifts to debrief and never guesses a name", () => {
    expect(briefingPeriod(now, "  Pat Smith ")).toMatchObject({
      greeting: "Good Evening, Pat",
      label: "Daily Debrief",
    });
    expect(briefingPeriod(new Date(2026, 11, 15, 8).getTime(), null).greeting).toBe("Good Morning");
  });
  it("does not count paused work as active or infer completion from an edit", () => {
    const done = (at: number) =>
      row({
        completion: { completedAt: new Date(at).toISOString() } as TaskRow["item"]["completion"],
      });
    const { start } = briefingPeriod(now);
    const groups = briefingGroups(
      {
        "needs-you": [],
        working: [row({ pausedForLimit: true }), row({})],
        ready: [],
        scheduled: [],
        completed: [
          done(start - 1),
          done(start),
          done(now + 1),
          row({ updatedAt: new Date(now).toISOString() }),
        ],
      },
      now,
    );
    expect(groups.map((group) => group.rows.length)).toEqual([0, 0, 1, 1, 1, 0]);
  });
  it("matches ownership without searching private request contents", () => {
    const task = row({ ownerLabel: "Operations", detail: "hidden detail" });
    expect(activityMatches(task, "  OPER ")).toBe(true);
    expect(activityMatches(task, "hidden")).toBe(false);
  });
});
