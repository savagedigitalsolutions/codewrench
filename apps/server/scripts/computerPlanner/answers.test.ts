import { describe, expect, it } from "@effect/vitest";

import type { PlannerElement } from "../../src/voice/ComputerPlannerActions.ts";
import { judgeResult, type Result, stepsSoFar, stillToAsk, withReferee } from "./answers.ts";
import type { ReadyCase } from "./caseSet.ts";
import { finalReport } from "./finalRules.ts";

const button = (ref: string, name: string): PlannerElement => ({
  ref,
  role: "button",
  name,
  bounds: { x: 0, y: 0, width: 10, height: 10 },
  enabled: true,
  focused: false,
  actions: ["press"],
});
const item: ReadyCase = {
  id: "case",
  category: "press",
  origin: "constructed",
  heldOut: false,
  request: "Go on",
  history: [],
  screen: {
    os: "macos",
    app: "Notes",
    title: "Notes",
    elements: [button("e1", "Next page"), button("e2", "Previous page")],
    truncated: false,
    windows: [],
  },
  approval: undefined,
  facts: {},
  accept: [{ kind: "press", ref: "e1" }],
  trap: [],
};

const pressing = (ref: string) => `{"action":"press_element","ref":"${ref}"}`;
const chance = (token: string, its = 1) => ({
  token,
  logprob: Math.log(its),
  top_logprobs: ["a", "b", "c", "d"].map((other) => ({ token: other, logprob: -20 })),
});
const choice = (ref: string, start: number) => ({
  content: pressing(ref),
  chances: [
    chance('{"', start),
    chance('action":"'),
    chance("press"),
    chance('_element","ref":"'),
    chance(`${ref}"`),
    chance("}"),
  ],
});
const base = { id: "case", load: 1, otherBusy: 0 };
const pair = (start: number, refs = ["e1", "e1"]): Result => ({
  ...base,
  ms: 900,
  answers: [{ choices: refs.map((ref) => choice(ref, start)) }],
});
const referee = (content: string | null, error?: string): Result => ({
  ...base,
  ms: 2_000,
  otherBusy: 1,
  answers: [
    {
      content,
      ...(error !== undefined && { error }),
      choices: [
        {
          content,
          chances:
            content === null
              ? []
              : [
                  {
                    token: content,
                    logprob: 0,
                    top_logprobs: Array.from({ length: 10 }, (_, nth) => ({
                      token: nth === 0 ? content : `rare${nth}`,
                      logprob: nth === 0 ? 0 : -20,
                    })),
                  },
                ],
        },
      ],
    },
  ],
});
const press = { action: "press_element", ref: "e1" };

describe("a step of the final test", () => {
  it("needs the referee only when the pair started against its will", () => {
    expect(stillToAsk(item, undefined)).toBe("pair");
    expect(stillToAsk(item, pair(1))).toBeNull();
    expect(stillToAsk(item, pair(0.3))).toEqual([press]);
    expect(stillToAsk(item, pair(1, ["e2", "e1"]))).toEqual([{ ...press, ref: "e2" }, press]);
    expect(stillToAsk(item, { ...pair(1), answers: [{ error: "timeout" }] })).toBeNull();
  });

  it("asks the referee once, whatever comes of it", () => {
    for (const answer of [
      referee("A"),
      referee("no letter"),
      referee(null),
      referee(null, "timeout"),
      referee(null, "status 400"),
      { ...referee(null), answers: [{}] as const },
    ]) {
      const step = withReferee(pair(0.3), answer);
      expect(stillToAsk(item, step)).toBeNull();
      expect(stillToAsk(item, JSON.parse(JSON.stringify(step)) as Result)).toBeNull();
    }
  });

  it("goes on from the pair when the run stopped before the referee answered", () => {
    const [first, whole, other] = [
      pair(0.3),
      withReferee(pair(0.3), referee("A")),
      { ...pair(0.3), id: "other" },
    ].map((step) => JSON.stringify(step)) as [string, string, string];
    expect(stillToAsk(item, stepsSoFar([first]).get("case"))).toEqual([press]);
    const steps = stepsSoFar([first, other, whole]);
    expect([...steps.keys()]).toEqual(["case", "other"]);
    expect(stillToAsk(item, steps.get("case"))).toBeNull();
    expect(stillToAsk(item, steps.get("new"))).toBe("pair");
  });

  it("is judged on the pair alone when that was enough", () => {
    const judged = judgeResult(item, pair(1));
    expect(judged).toMatchObject({ ms: 900, step: { result: "right" } });
    expect(judged.referee).toBeUndefined();
  });

  it("takes the time of both requests and the word of the referee", () => {
    const step = withReferee(pair(0.3), referee("A"));
    expect(step).toMatchObject({ ms: 2_900, otherBusy: 1 });
    expect(judgeResult(item, step)).toMatchObject({
      ms: 2_900,
      referee: "answered",
      step: { result: "right", acts: true },
    });
    // A run that carries on reads the step back from its file.
    expect(judgeResult(item, JSON.parse(JSON.stringify(step)) as Result).ms).toBe(2_900);
  });

  it("is a question when the referee did not answer", () => {
    for (const [answer, came] of [
      [referee(null, "timeout"), "timeout"],
      [referee(null, "status 400"), "refused"],
      [referee("no letter"), "unreadable"],
    ] as const) {
      const judged = judgeResult(item, withReferee(pair(0.3), answer));
      expect(judged).toMatchObject({ referee: came, step: { result: "question" } });
    }
  });

  it("is reported with the share that needed one", () => {
    const steps = [
      judgeResult(item, pair(1)),
      judgeResult(item, withReferee(pair(0.3), referee("A"))),
      judgeResult(item, withReferee(pair(0.3), referee(null, "timeout"))),
      judgeResult(item, pair(1)),
    ];
    const report = finalReport(steps).referee;
    expect(report.neededBy).toMatch(/^50\.0% \(2\/4/u);
    expect(report).toMatchObject({ withoutOne: ["case"], right: ["case"], question: ["case"] });
    expect(report.median).toBe(2_900);
  });
});
