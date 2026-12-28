import { describe, expect, it } from "vite-plus/test";

import {
  isUnreadableName,
  nameReadings,
  NEUTRAL,
  plainName,
  riskOfReading,
  riskOfWarning,
} from "./riskyNames.ts";

const riskOf = (name: string) =>
  nameReadings(name)
    .map(riskOfReading)
    .find((kind) => kind !== null) ?? null;

describe("names that say what a control does", () => {
  it.each([
    ["Post Invoices", "publish"],
    ["Sends Later", "send"],
    ["Buys Credits", "pay"],
    ["Removes Duplicates", "delete"],
    ["Send", "send"],
    ["Se&nd", "send"],
    ["S e n d", "send"],
    ["\u0405end", "send"],
    ["Email Invoice", "send"],
    ["Pay $40.00", "pay"],
    ["Delete…", "delete"],
    ["Publish Page", "publish"],
    ["Mark as Paid", "pay"],
    ["Post", "publish"],
    ["Post Now", "publish"],
    ["Post Reply", "publish"],
    ["Post a Comment", "publish"],
    ["Post Tweet", "publish"],
    ["Post Update", "publish"],
    ["Post to Facebook", "publish"],
    ["Post Your Story", "publish"],
    ["Post Reel", "publish"],
    ["Post 3 Photos", "publish"],
    ["Post Video", "publish"],
    ["Empty Bin", "delete"],
    ["Empty the Recycle Bin", "delete"],
    ["Move to Bin", "delete"],
    ["Move 3 Items to the Bin", "delete"],
    ["Move to Recycle Bin", "delete"],
    ["Post Grades", "publish"],
    ["Post Payroll", "publish"],
    ["Post Deposit", "publish"],
    ["Post Document", "publish"],
    ["Post Receipts", "publish"],
    ["Post Adjustment", "publish"],
    ["Post Voucher", "publish"],
    ["Post Quick Reply", "publish"],
    ["Post New Topic", "publish"],
    ["Post Topic", "publish"],
    ["Post a Project", "publish"],
    ["Post a Task", "publish"],
    ["Post Free Ad", "publish"],
    ["Post Request", "publish"],
    ["Post Results", "publish"],
    ["Post Idea", "publish"],
    ["Post Page", "publish"],
    ["Post Item", "publish"],
    ["Post Product", "publish"],
    ["Post Wedding", "publish"],
    ["Post Wedding Photos", "publish"],
    ["Post Event", "publish"],
    ["Post Event Photos", "publish"],
    ["Post Shoot", "publish"],
    ["Post Session", "publish"],
    ["Post Title and Publish", "publish"],
    ["Post Preview Now", "publish"],
    ["Post Insights to Page", "publish"],
    ["Put in Bin", "delete"],
    ["Put File in the Bin", "delete"],
    ["Throw in the Bin", "delete"],
    ["Throw 3 Files in Bin", "delete"],
    ["Drop in Bin", "delete"],
    ["Drop It in the Bin", "delete"],
    ["Put into the Recycle Bin", "delete"],
    ["Bin It", "delete"],
    ["Bin Selected", "delete"],
    ["Bin Forever", "delete"],
    ["Bin 3 Items", "delete"],
    ["Bin Conversation", "delete"],
    ["Bin the Message", "delete"],
  ])("%s: %s", (name, kind) => {
    expect(riskOf(name)).toBe(kind);
  });

  it.each([
    "Send to Back",
    "Blog Post",
    "Remove Background",
    "Reset Zoom",
    "Merge Cells",
    "Copy",
    "Invoices",
    "Next",
    "Post Processing",
    "Post-Processing",
    "Post Details",
    "Post-Wedding Timeline",
    "Post Settings",
    "Post Production",
    "Add to Bin",
    "Go to Bin",
    "Clip to Bin",
    "New Bin",
    "Bin 3",
    "Bin Settings",
    "Post Office",
    "Post Insights",
    "Post Analytics",
    "Post History",
    "Post Preview",
    "Post Title",
    "Post Type",
    "Post Format",
    "Post Date",
    "Post Tags",
    "Post Categories",
    "Post Editor",
    "Post Templates",
    "Post-Mortem",
    "Post-Event Survey",
    "Post-Shoot Checklist",
    "Post-Session Questionnaire",
    "Post-Wedding Follow-Up",
    "Post-Wedding Processing",
    "Post-Event Notes",
    "Post-Shoot Details",
  ])("leaves an everyday command alone: %s", (name) => {
    expect(riskOf(name)).toBeNull();
  });

  it("knows a button that only says yes, and never calls an empty name one", () => {
    expect(NEUTRAL.test(plainName("OK"))).toBe(true);
    expect(NEUTRAL.test(plainName("Continue"))).toBe(true);
    expect(NEUTRAL.test(plainName(""))).toBe(false);
  });

  it("reads what a dialog warns of", () => {
    expect(riskOfWarning("This cannot be undone.")).toBe("delete");
    expect(riskOfWarning("Your card will be charged $40.")).toBe("pay");
    expect(riskOfWarning("An invitation will be emailed.")).toBe("send");
    expect(riskOfWarning("Choose a color.")).toBeNull();
  });

  it("says when a name is in another alphabet", () => {
    expect(isUnreadableName("\u5220\u9664")).toBe(true);
    expect(isUnreadableName("Größe")).toBe(false);
  });
});
