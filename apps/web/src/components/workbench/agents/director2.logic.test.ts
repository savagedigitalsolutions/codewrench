import { describe, expect, it } from "vite-plus/test";
import type { DirectorItemId } from "@t3tools/contracts";

import { makeItem } from "@t3tools/shared/director2Fixtures";

import {
  NO_DEPARTMENT,
  agentNow,
  orgChart,
  batchChoices,
  batchKey,
  companiesOf,
  directorElsewhere,
  groupByDepartment,
  needsByDepartment,
  resolveAgentView,
} from "./director2.logic";

describe("resolveAgentView", () => {
  it("routes retired settings to setup with either flag value", () => {
    for (const view of ["director", "choose-main"] as const) {
      expect(resolveAgentView(view, true)).toBe("first-run");
      expect(resolveAgentView(view, false)).toBe("first-run");
    }
  });

  it("folds the team board, check-ins and Tasks into Work, and details into Team", () => {
    expect(resolveAgentView("board", true)).toBe("work");
    expect(resolveAgentView("checkins", true)).toBe("work");
    expect(resolveAgentView("tasks", true)).toBe("work");
    expect(resolveAgentView("details", true)).toBe("team");
    expect(resolveAgentView("conversation", true)).toBe("conversation");
    expect(resolveAgentView("schedules", true)).toBe("schedules");
  });

  it("opens Tasks for a new view while Director 2.0 is off, and keeps the first run reachable", () => {
    expect(resolveAgentView("today", false)).toBe("tasks");
    // Computers is its own page in both layouts.
    expect(resolveAgentView("computers", false)).toBe("computers");
    expect(resolveAgentView("first-run", false)).toBe("first-run");
    expect(resolveAgentView("board", false)).toBe("board");
  });
});

describe("directorElsewhere", () => {
  const env = (id: string, directorOn: boolean, connected = true) => ({
    id,
    label: id.toUpperCase(),
    connected,
    directorOn,
  });

  it("names the environment that runs the Director when this one does not", () => {
    expect(
      directorElsewhere({ currentId: "mac", environments: [env("mac", false), env("box", true)] }),
    ).toEqual({ id: "box", label: "BOX", currentLabel: "MAC" });
  });

  it("says nothing when this environment runs the Director, or there is only one", () => {
    expect(
      directorElsewhere({ currentId: "box", environments: [env("mac", false), env("box", true)] }),
    ).toBeNull();
    expect(directorElsewhere({ currentId: "mac", environments: [env("mac", false)] })).toBeNull();
    expect(directorElsewhere({ currentId: null, environments: [env("box", true)] })).toBeNull();
  });

  it("does not point at an environment that is offline or has the Director off", () => {
    expect(
      directorElsewhere({
        currentId: "mac",
        environments: [env("mac", false), env("box", true, false), env("pc", false)],
      }),
    ).toBeNull();
  });
});

const placed = (id: string, company?: string, department?: string) => ({
  profile: {
    id,
    org: company && department ? { company, department, reportsTo: null } : undefined,
  },
});

describe("departments", () => {
  const agents = [
    placed("director", "Acme Studios", "Director"),
    placed("b", "Savage Digital Solutions", "Sales"),
    placed("a", "Acme Studios", "Sales"),
    placed("loose"),
    placed("c", "Acme Studios", "Sales"),
  ];

  it("lists each company once, in name order", () => {
    expect(companiesOf(agents.map((agent) => agent.profile))).toEqual([
      "Acme Studios",
      "Savage Digital Solutions",
    ]);
  });

  it("groups by company and department, with unplaced agents last", () => {
    const groups = groupByDepartment(agents, null);
    expect(groups.map((group) => [group.company, group.department])).toEqual([
      ["Acme Studios", "Director"],
      ["Acme Studios", "Sales"],
      ["Savage Digital Solutions", "Sales"],
      [null, NO_DEPARTMENT],
    ]);
    expect(groups[1]!.members.map((agent) => agent.profile.id)).toEqual(["a", "c"]);
  });

  it("keeps one company's departments, and the Director wherever it sits", () => {
    const groups = groupByDepartment(agents, "Savage Digital Solutions", "director");
    expect(groups.map((group) => [group.department, group.members.length])).toEqual([
      ["Sales", 1],
      [NO_DEPARTMENT, 1],
    ]);
    expect(groups[1]!.members[0]!.profile.id).toBe("director");
  });

  it("files a question under its agent's department, or its requester's", () => {
    const profiles = new Map(agents.map((agent) => [agent.profile.id, agent.profile]));
    const onLane = makeItem({ id: "one" as DirectorItemId, laneAgentId: "b" });
    const requested = makeItem({
      id: "two" as DirectorItemId,
      laneAgentId: null,
      requestedByAgentId: "a",
    });
    const nobody = makeItem({ id: "three" as DirectorItemId, laneAgentId: null });
    const groups = needsByDepartment([onLane, requested, nobody], profiles, null);
    expect(groups.map((group) => [group.department, group.members.map((item) => item.id)])).toEqual(
      [
        ["Sales", ["two"]],
        ["Sales", ["one"]],
        [NO_DEPARTMENT, ["three"]],
      ],
    );
  });

  it("answers a batch only with the choices every question shares", () => {
    const confirm = { questionKind: "confirm_done" as const, questionChoices: undefined };
    expect(batchChoices([confirm, confirm]).map((choice) => choice.label)).toEqual([
      "Looks Done",
      "Run It Again",
      "Cancel",
    ]);
    expect(batchChoices([confirm, { questionKind: "allow" as const }])).toEqual([]);
    const offered = { questionKind: "run_again" as const, questionChoices: ["Use the old copy"] };
    expect(batchKey(offered)).not.toBe(batchKey({ ...offered, questionChoices: ["Other"] }));
    expect(batchChoices([offered]).map((choice) => choice.label)).toEqual([
      "Use the old copy",
      "Cancel",
    ]);
  });
});

describe("orgChart", () => {
  const agents = [
    placed("director", "Acme Studios", "Director"),
    placed("b", "Savage Digital Solutions", "Sales"),
    placed("a", "Acme Studios", "Sales"),
    placed("loose"),
    placed("m", "Acme Studios", "Marketing"),
  ];

  it("puts the Director on top and each company's departments under it", () => {
    const chart = orgChart(agents, null, "director");
    expect(chart.director?.profile.id).toBe("director");
    expect(
      chart.companies.map((entry) => [
        entry.company,
        entry.departments.map((group) => [
          group.department,
          group.members.map((a) => a.profile.id),
        ]),
      ]),
    ).toEqual([
      [
        "Acme Studios",
        [
          ["Marketing", ["m"]],
          ["Sales", ["a"]],
        ],
      ],
      ["Savage Digital Solutions", [["Sales", ["b"]]]],
    ]);
    expect(chart.unplaced.map((agent) => agent.profile.id)).toEqual(["loose"]);
  });

  it("keeps one company and the Director when a company is chosen", () => {
    const chart = orgChart(agents, "Savage Digital Solutions", "director");
    expect(chart.director?.profile.id).toBe("director");
    expect(chart.companies.map((entry) => entry.company)).toEqual(["Savage Digital Solutions"]);
    expect(chart.unplaced).toEqual([]);
  });

  it("has no top when no Director is set", () => {
    const chart = orgChart(agents, null, null);
    expect(chart.director).toBeNull();
    expect(chart.companies[0]!.departments.map((group) => group.department)).toEqual([
      "Director",
      "Marketing",
      "Sales",
    ]);
  });
});

describe("agentNow", () => {
  const nowMs = Date.parse("2026-11-21T10:00:00Z");

  it("shows the running item before a question or what is next", () => {
    const items = [
      makeItem({ id: "q" as DirectorItemId, laneAgentId: "a", state: "queued", title: "Next" }),
      makeItem({ id: "n" as DirectorItemId, laneAgentId: "a", state: "needs_owner", title: "Ask" }),
      makeItem({
        id: "r" as DirectorItemId,
        laneAgentId: "a",
        state: "running",
        title: "Build the page",
        startedAt: "2026-11-21T09:50:00Z",
      }),
      makeItem({ id: "o" as DirectorItemId, laneAgentId: "b", state: "running", title: "Other" }),
    ];
    const now = agentNow(items, "a", "Opus 5.5", nowMs);
    expect(now?.title).toBe("Build the page");
    expect(now?.step).toContain("10m");
    expect(now?.model).toBe("Opus 5.5");
    expect(agentNow(items.slice(0, 2), "a", null, nowMs)?.title).toBe("Ask");
  });

  it("is null when the agent has nothing open", () => {
    const items = [makeItem({ laneAgentId: "a", state: "done" })];
    expect(agentNow(items, "a", null, nowMs)).toBeNull();
  });
});
