import { describe, expect, it } from "vite-plus/test";
import {
  type JevAdvice,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  adjustAdvice,
  capSelection,
  chooseSelection,
  isWritingTask,
  ladderRank,
  localAdvice,
  mergeAdvice,
  modelWeeklyPace,
  pickedOnPurpose,
  type SelectionAdvice,
  spareModelAllowance,
  stepUpTarget,
  weeklyPace,
} from "./automaticSelection.ts";

const WRITING = [
  "write the download page",
  "update my résumé",
  "Update my resume for the Acme job",
  "Rewrite the landing page copy",
  "draft an email to the client about the delay",
  "tailor my cover letter to this job posting",
  "proofread the newsletter",
  "write up the case study",
  "Make the homepage headline better",
  "polish my bio",
  "write a blog post about our new API",
  "create an FAQ for the pricing page",
  "improve the product description",
  "write a message to the customer about the refund",
  "redo the about page",
  "fix the wording on the help article",
  "Update my CV with the new job",
  "write the press release",
  "draft the proposal for Acme",
  "edit the article",
  "fix the layout bug. Then write the home page",
  "write a job application answer about leadership",
];

const NOT_WRITING = [
  "write a test",
  "write a function",
  "write a test for the email sender",
  "write a unit test for the page",
  "update the page component's props",
  "fix the email validation regex",
  "create a report endpoint",
  "copy the file",
  "make a copy of the file",
  "the content-type header is wrong",
  "fix the commit message hook",
  "fix the layout of the landing page",
  "edit the post route",
  "fix the post request handler",
  "update the email schema migration",
  "write a script to export the report",
  "what does this page do?",
  "add a loading state to the upload button",
  "refactor the billing module",
  "",
];

describe("isWritingTask", () => {
  it.each(WRITING)("is true for %j", (task) => {
    expect(isWritingTask(task)).toBe(true);
  });
  it.each(NOT_WRITING)("is false for %j", (task) => {
    expect(isWritingTask(task)).toBe(false);
  });
});

const advice = (
  capability: SelectionAdvice["capability"],
  effort: SelectionAdvice["effort"],
  confidence = 0.9,
): SelectionAdvice => ({
  judge: "jev",
  capability,
  effort,
  capabilityConfidence: confidence,
  effortConfidence: confidence,
});

const FLOOR_NOTE = "writing for a reader is never turned down";

describe("hard work in adjustAdvice", () => {
  const task = "refactor the routing service and fix the failing tests";
  it("keeps an advanced task's effort under the saving preference and a pace far ahead", () => {
    const pace = { usedPercent: 90, elapsedPercent: 20 };
    const { advice: result, notes } = adjustAdvice(advice("advanced", "high"), "save", pace, task);
    expect(result).toMatchObject({ capability: "advanced", effort: "high" });
    expect(notes).toContain("hard work keeps its effort");
  });

  it("still trims everyday work when ahead of pace", () => {
    const pace = { usedPercent: 90, elapsedPercent: 75 };
    const { advice: result } = adjustAdvice(advice("standard", "high"), "balanced", pace, task);
    expect(result).toMatchObject({ capability: "standard", effort: "medium" });
  });

  it("does not raise an advanced task above what it was judged at", () => {
    const { advice: result, notes } = adjustAdvice(
      advice("advanced", "medium"),
      "balanced",
      null,
      task,
    );
    expect(result).toMatchObject({ capability: "advanced", effort: "medium" });
    expect(notes).not.toContain("hard work keeps its effort");
  });
});

describe("the writing floor in adjustAdvice", () => {
  const writing = "write the download page";
  it("lifts basic and low to standard and medium, and says so", () => {
    const { advice: result, notes } = adjustAdvice(
      advice("basic", "low"),
      "balanced",
      null,
      writing,
    );
    expect(result).toMatchObject({ capability: "standard", effort: "medium" });
    expect(notes).toContain(FLOOR_NOTE);
  });

  it("holds against the saving preference and a weekly pace far ahead", () => {
    const pace = { usedPercent: 90, elapsedPercent: 20 };
    const { advice: result, notes } = adjustAdvice(
      advice("standard", "medium"),
      "save",
      pace,
      writing,
    );
    expect(result).toMatchObject({ capability: "standard", effort: "medium" });
    expect(notes).toContain(FLOOR_NOTE);
  });

  it("adds no note when it changed nothing", () => {
    const { advice: result, notes } = adjustAdvice(
      advice("advanced", "high"),
      "balanced",
      null,
      writing,
    );
    expect(result).toMatchObject({ capability: "advanced", effort: "high" });
    expect(notes).not.toContain(FLOOR_NOTE);
  });

  it("keeps an unsure judge's low confidence, so the model is still kept", () => {
    const { advice: result } = adjustAdvice(advice("basic", "low", 0.4), "balanced", null, writing);
    expect(result).toMatchObject({
      capability: "standard",
      effort: "medium",
      capabilityConfidence: 0.4,
    });
  });

  it("changes nothing outside writing tasks", () => {
    const { advice: result, notes } = adjustAdvice(
      advice("basic", "low"),
      "balanced",
      null,
      "what does this function do?",
    );
    expect(result).toMatchObject({ capability: "basic", effort: "low" });
    expect(notes).not.toContain(FLOOR_NOTE);
    const saved = adjustAdvice(
      advice("standard", "medium"),
      "save",
      null,
      "fix the email validation regex",
    );
    expect(saved.advice).toMatchObject({ capability: "standard", effort: "low" });
  });
});

describe("local rules and writing", () => {
  it("does not call a writing request basic or low", () => {
    for (const task of [
      "Can you proofread my cover letter?",
      "Is it ok to polish my bio?",
      "write the download page",
    ])
      expect(localAdvice(task, 0)).toMatchObject({ capability: "standard", effort: "medium" });
  });
  it("still calls a plain question basic", () => {
    expect(localAdvice("What does this function do?", 0)).toMatchObject({
      capability: "basic",
      effort: "low",
    });
  });
});

describe("which work counts as advanced", () => {
  it.each([
    "review this PR",
    "Plan the next step and design the settings page",
    "refactor the billing module and audit the error handling",
    "debug why the button does not respond",
    "fix the security of the login form wording",
    "investigate the failing test",
  ])("leaves the everyday request %j on standard", (task) => {
    expect(localAdvice(task, 0)).toMatchObject({ capability: "standard", effort: "medium" });
  });
  it.each([
    "We have a production outage, probably a race condition in the queue worker",
    "plan the data migration from Postgres to the new schema",
    "do a security review of the upload endpoint",
    "find the memory leak in the renderer",
    "this deadlock only shows up under load",
    "the architecture review covers three microservices",
    "profiling shows the sync loop is the bottleneck",
    "change the API in several repos at once",
  ])("calls %j advanced", (task) => {
    expect(localAdvice(task, 0)).toMatchObject({
      capability: "advanced",
      effort: "high",
      capabilityConfidence: 0.7,
    });
  });
  it("treats only very long input or three attachments as a weaker advanced signal", () => {
    expect(localAdvice("a".repeat(3_000), 0)).toMatchObject({ capability: "standard" });
    expect(localAdvice("a".repeat(4_001), 0)).toMatchObject({
      capability: "advanced",
      capabilityConfidence: 0.6,
    });
    // The router reads at most 4,000 characters of a message but passes the whole length.
    expect(localAdvice("a".repeat(4_000), 0, 9_000)).toMatchObject({ capability: "advanced" });
    expect(localAdvice("short", 2)).toMatchObject({ capability: "standard" });
    expect(localAdvice("short", 3)).toMatchObject({
      capability: "advanced",
      capabilityConfidence: 0.6,
    });
  });
});

describe("Jev's advanced verdict", () => {
  const jev = (capability: JevAdvice["capability"], confidence: number) =>
    ({
      requestId: "test",
      receiptId: "receipt",
      model: "jev-1.13.0",
      costMicroUsd: 10,
      inputTokens: 10,
      capability,
      effort: "high",
      skillName: null,
      confidence: { capability: confidence, effort: confidence, skill: 0 },
    }) as JevAdvice;
  it("needs 0.7 to move up to advanced and otherwise resolves to standard", () => {
    expect(mergeAdvice(jev("advanced", 0.6))).toMatchObject({
      capability: "standard",
      capabilityConfidence: 0.6,
    });
    expect(mergeAdvice(jev("advanced", 0.69))).toMatchObject({ capability: "standard" });
    expect(mergeAdvice(jev("advanced", 0.7))).toMatchObject({ capability: "advanced" });
    expect(mergeAdvice(jev("advanced", 0.8))).toMatchObject({ capability: "advanced" });
  });
  it("leaves the other verdicts to the usual thresholds", () => {
    expect(mergeAdvice(jev("basic", 0.6))).toMatchObject({ capability: "basic" });
    expect(mergeAdvice(jev("standard", 0.6))).toMatchObject({ capability: "standard" });
  });
});

describe("a writing task on a thread at high effort", () => {
  const effort = {
    id: "effort",
    label: "Effort",
    type: "select" as const,
    options: ["low", "medium", "high"].map((id) => ({ id, label: id })),
  };
  const id = ProviderInstanceId.make("account-a");
  const provider = {
    instanceId: id,
    driver: ProviderDriverKind.make("claudeAgent"),
    models: ["claude-opus-5", "claude-sonnet-5", "claude-haiku-5"].map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: { optionDescriptors: [effort] },
    })),
  } as unknown as ServerProvider;
  const ladder = {
    basic: "claude-haiku-5",
    standard: "claude-sonnet-5",
    advanced: "claude-opus-5",
  };
  const current = {
    instanceId: id,
    model: "claude-sonnet-5",
    options: [{ id: "effort", value: "high" }],
  };

  const run = (
    preference: "save" | "balanced",
    pace: { usedPercent: number; elapsedPercent: number } | null,
    task: string,
  ) => {
    const adjusted = adjustAdvice(advice("basic", "low"), preference, pace, task);
    return chooseSelection({ provider, current, advice: adjusted.advice, ladder }).selection;
  };

  it("stays on its model and at high effort when the user prefers saving", () => {
    expect(run("save", null, "update my résumé")).toEqual(current);
  });
  it("stays on its model and at high effort when the weekly pace is far ahead", () => {
    expect(
      run("balanced", { usedPercent: 90, elapsedPercent: 20 }, "write the download page"),
    ).toEqual(current);
  });
  it("a simple non-writing task is still turned down as before", () => {
    expect(run("save", null, "what does this function do?")).toEqual({
      instanceId: id,
      model: "claude-haiku-5",
      options: [{ id: "effort", value: "low" }],
    });
  });
});

describe("usage cut, 2026-11-12", () => {
  const effort = {
    id: "effort",
    label: "Effort",
    type: "select" as const,
    options: ["low", "medium", "high", "xhigh"].map((id) => ({ id, label: id })),
  };
  const id = ProviderInstanceId.make("claude-main");
  const NOW = Date.parse("2026-11-12T12:00:00Z");
  const WEEK_MINS = 7 * 24 * 60;
  // Resets in 5 days: 2 of 7 days gone, so about 29% of the week has passed.
  const resetsAt = "2026-11-17T12:00:00.000Z";
  const claude = (
    windows: ReadonlyArray<{ id: string; usedPercent: number }> = [],
  ): ServerProvider =>
    ({
      instanceId: id,
      driver: ProviderDriverKind.make("claudeAgent"),
      models: ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5"].map(
        (slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: { optionDescriptors: [effort] },
        }),
      ),
      usageLimits: {
        windows: windows.map((window) => ({
          ...window,
          kind: "weekly",
          resetsAt,
          windowDurationMins: WEEK_MINS,
        })),
      },
    }) as unknown as ServerProvider;
  const ladder = {
    basic: "claude-haiku-5",
    standard: "claude-sonnet-5-5",
    advanced: "claude-opus-5-5",
  };
  const on = (model: string, level = "low") => ({
    instanceId: id,
    model,
    options: [{ id: "effort", value: level }],
  });
  const fableDefault = on("claude-fable-5-2", "low");

  describe("pickedOnPurpose", () => {
    it("counts the configured default as not picked", () => {
      expect(pickedOnPurpose(fableDefault, false, fableDefault)).toBe(false);
    });
    it("counts a pin, a different model or no default as picked", () => {
      expect(pickedOnPurpose(fableDefault, true, fableDefault)).toBe(true);
      expect(pickedOnPurpose(on("claude-opus-5-5"), false, fableDefault)).toBe(true);
      expect(pickedOnPurpose(fableDefault, false, null)).toBe(true);
    });
  });

  describe("chooseSelection with pinned", () => {
    const simple = advice("basic", "low");
    it("steps a default Fable thread down for simple work", () => {
      const chosen = chooseSelection({
        provider: claude(),
        current: fableDefault,
        advice: simple,
        ladder,
        pinned: false,
      });
      expect(chosen.selection.model).toBe("claude-haiku-5");
    });
    it("keeps Fable the person picked", () => {
      for (const pinned of [true, undefined]) {
        const chosen = chooseSelection({
          provider: claude(),
          current: fableDefault,
          advice: simple,
          ladder,
          ...(pinned === undefined ? {} : { pinned }),
        });
        expect(chosen.selection.model).toBe("claude-fable-5-2");
      }
    });
  });

  describe("stepUpTarget", () => {
    it("moves a held Sonnet thread up to the default, keeping the higher effort", () => {
      expect(
        stepUpTarget({
          provider: claude(),
          current: on("claude-sonnet-5-5", "high"),
          ladder,
          defaultSelection: fableDefault,
        }),
      ).toEqual(on("claude-fable-5-2", "high"));
    });
    it("uses the default's effort when it is higher", () => {
      expect(
        stepUpTarget({
          provider: claude(),
          current: on("claude-haiku-5", "low"),
          ladder,
          defaultSelection: on("claude-fable-5-2", "medium"),
        }),
      ).toEqual(on("claude-fable-5-2", "medium"));
    });
    it("uses the advanced rung without a default on this account", () => {
      expect(
        stepUpTarget({ provider: claude(), current: on("claude-sonnet-5-5"), ladder }),
      ).toEqual(on("claude-opus-5-5"));
      expect(
        stepUpTarget({
          provider: claude(),
          current: on("claude-sonnet-5-5"),
          ladder,
          defaultSelection: { instanceId: ProviderInstanceId.make("other"), model: "x" },
        }),
      ).toEqual(on("claude-opus-5-5"));
    });
    it("never steps down or sideways", () => {
      expect(
        stepUpTarget({
          provider: claude(),
          current: fableDefault,
          ladder,
          defaultSelection: fableDefault,
        }),
      ).toBeNull();
      expect(
        stepUpTarget({ provider: claude(), current: on("claude-opus-5-5"), ladder }),
      ).toBeNull();
      // Priced: a dearer current model is not below the target.
      expect(
        stepUpTarget({
          provider: claude(),
          current: on("claude-sonnet-5-5"),
          ladder,
          priceOf: (model) => (model === "claude-sonnet-5-5" ? 10 : 5),
        }),
      ).toBeNull();
    });
  });

  describe("ladderRank and capSelection", () => {
    it("ranks the rungs, and a non-default model outside the ladder above them", () => {
      const provider = claude();
      expect(ladderRank(provider, "claude-haiku-5", ladder)).toBe(1);
      expect(ladderRank(provider, "claude-sonnet-5-5", ladder)).toBe(2);
      expect(ladderRank(provider, "claude-opus-5-5", ladder)).toBe(3);
      expect(ladderRank(provider, "claude-fable-5-2", ladder)).toBe(4);
      expect(ladderRank(provider, "unknown-model", ladder)).toBeNull();
    });
    it("caps agent-created Fable work at Opus", () => {
      expect(
        capSelection({
          provider: claude(),
          selection: on("claude-fable-5-2", "high"),
          ladder,
          maxRank: 3,
        }),
      ).toEqual({
        selection: on("claude-opus-5-5", "high"),
        note: "work an agent started without naming a model runs at most on claude-opus-5-5",
      });
    });
    it("caps at the parent's rung, and leaves work at or below it", () => {
      expect(
        capSelection({ provider: claude(), selection: on("claude-opus-5-5"), ladder, maxRank: 2 })
          ?.selection.model,
      ).toBe("claude-sonnet-5-5");
      expect(
        capSelection({
          provider: claude(),
          selection: on("claude-sonnet-5-5"),
          ladder,
          maxRank: 3,
        }),
      ).toBeNull();
    });
  });

  describe("Fable's own weekly allowance", () => {
    it("is left out of the account's weekly pace and read by modelWeeklyPace", () => {
      const provider = claude([
        { id: "seven_day", usedPercent: 30 },
        { id: "seven_day_fable", usedPercent: 80 },
      ]);
      expect(weeklyPace(provider, NOW)?.usedPercent).toBe(30);
      expect(modelWeeklyPace(provider, "claude-fable-5-2", NOW)?.usedPercent).toBe(80);
      expect(modelWeeklyPace(provider, "claude-opus-5-5", NOW)).toBeNull();
    });
    it("moves Fable work to Opus when Fable runs ahead of the week", () => {
      const spared = spareModelAllowance({
        provider: claude([{ id: "seven_day_fable", usedPercent: 80 }]),
        selection: fableDefault,
        ladder,
        now: NOW,
      });
      expect(spared?.selection).toEqual(on("claude-opus-5-5"));
      expect(spared?.note).toContain("ahead of pace");
    });
    it("reads gemini-weekly (ignoring unused 3p-weekly) for a Gemini-only Antigravity account", () => {
      const ag = {
        ...claude([
          { id: "3p-weekly", usedPercent: 0 },
          { id: "gemini-weekly", usedPercent: 72 },
        ]),
        driver: ProviderDriverKind.make("antigravity"),
        models: [
          {
            slug: "gemini-3.8-flash",
            name: "Gemini 3.8 Flash",
            isCustom: false,
            isDefault: false,
            capabilities: null,
          },
          {
            slug: "gemini-4-carbon",
            name: "Gemini 4 Carbon",
            isCustom: false,
            isDefault: true,
            capabilities: null,
          },
        ],
      };
      expect(weeklyPace(ag, NOW)?.usedPercent).toBe(72);
      expect(modelWeeklyPace(ag, "gemini-4-carbon", NOW)).toBeNull();
    });
    it("leaves Fable alone when it is on pace", () => {
      expect(
        spareModelAllowance({
          provider: claude([{ id: "seven_day_fable", usedPercent: 30 }]),
          selection: fableDefault,
          ladder,
          now: NOW,
        }),
      ).toBeNull();
    });
  });
});
