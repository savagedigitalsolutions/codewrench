import { describe, expect, it } from "@effect/vitest";
import type { DirectorItemId, DirectorItemState } from "@t3tools/contracts";

import { iso } from "./DirectorDecide.ts";
import {
  DEFAULT_SCOUT_CAPS,
  laneFor,
  scoutFindingJobKind,
  scoutRouteAgent,
  REOPEN_AFTER_DISMISSED_MS,
  REOPEN_AFTER_DONE_MS,
  reconcileScout,
  recordOpened,
  type ScoutFinding,
  type ScoutItemView,
  type ScoutLedgerRow,
  type ScoutReconcileInput,
  type ScoutScan,
} from "./ScoutReconcile.ts";

const T0 = Date.parse("2026-11-03T12:00:00.000Z");
const SCAN = 15 * 60_000;

const finding = (key: string, overrides: Partial<ScoutFinding> = {}): ScoutFinding => ({
  key,
  source: "threads",
  scope: "threads:shells",
  fingerprint: "f1",
  title: `Problem ${key}`,
  spec: "Look into it.",
  acceptance: [{ kind: "source_cleared", target: key }],
  priority: "normal",
  expectedMinutes: 20,
  ...overrides,
});

const ok = (findings: ReadonlyArray<ScoutFinding>, scope = "threads:shells"): ScoutScan => ({
  scope,
  source: "threads",
  ok: true,
  findings,
});

/** Runs scans one after another the way the service does, keeping the ledger and items. */
class World {
  ledger = new Map<string, ScoutLedgerRow>();
  items = new Map<DirectorItemId, ScoutItemView>();
  created: string[] = [];
  closed: string[] = [];
  now = T0;
  private next = 0;

  scan(scans: ReadonlyArray<ScoutScan>, overrides: Partial<ScoutReconcileInput> = {}) {
    const plan = reconcileScout({
      scans,
      ledger: [...this.ledger.values()],
      items: this.items,
      createdToday: new Map(),
      caps: DEFAULT_SCOUT_CAPS,
      now: this.now,
      ...overrides,
    });
    for (const row of plan.ledger) this.ledger.set(row.key, row);
    for (const { row } of plan.create) {
      const id = `item_${++this.next}` as DirectorItemId;
      this.items.set(id, { id, state: "queued", updatedAt: iso(this.now) });
      this.ledger.set(row.key, recordOpened(row, id, this.now));
      this.created.push(row.key);
    }
    for (const { itemId } of plan.close) {
      this.closed.push(itemId);
      this.finish(itemId, "cancelled");
    }
    this.now += SCAN;
    return plan;
  }

  finish(id: DirectorItemId, state: DirectorItemState) {
    this.items.set(id, { id, state, updatedAt: iso(this.now) });
  }

  itemFor(key: string) {
    return this.ledger.get(key)?.itemId ?? null;
  }
}

describe("reconcileScout", () => {
  it("adds one item for a problem only after it is seen twice", () => {
    const world = new World();
    world.scan([ok([finding("a")])]);
    expect(world.created).toEqual([]);
    world.scan([ok([finding("a")])]);
    expect(world.created).toEqual(["a"]);
    // Still there on every later scan: still one item.
    for (let i = 0; i < 10; i++) world.scan([ok([finding("a")])]);
    expect(world.created).toEqual(["a"]);
  });

  it("counts a problem listed twice in one scan once", () => {
    const world = new World();
    world.scan([ok([finding("a"), finding("a")])]);
    world.scan([ok([finding("a"), finding("a")])]);
    expect(world.created).toEqual(["a"]);
  });

  it("makes nothing for a problem that fixes itself before the second sighting", () => {
    const world = new World();
    world.scan([ok([finding("flap")])]);
    world.scan([ok([])]);
    world.scan([ok([])]);
    world.scan([ok([finding("flap")])]);
    expect(world.created).toEqual([]);
  });

  it("closes work not started yet once the problem is gone for two scans", () => {
    const world = new World();
    world.scan([ok([finding("a")])]);
    world.scan([ok([finding("a")])]);
    const id = world.itemFor("a")!;
    world.scan([ok([])]);
    expect(world.closed).toEqual([]);
    world.scan([ok([])]);
    expect(world.closed).toEqual([id]);
    expect(world.ledger.get("a")?.clearedAt).not.toBeNull();
  });

  it("lets running work finish when its problem clears", () => {
    const world = new World();
    world.scan([ok([finding("a")])]);
    world.scan([ok([finding("a")])]);
    const id = world.itemFor("a")!;
    world.finish(id, "running");
    world.scan([ok([])]);
    world.scan([ok([])]);
    expect(world.closed).toEqual([]);
    expect(world.ledger.get("a")?.clearedAt).not.toBeNull();
  });

  it("changes nothing for a scope that could not be read", () => {
    const world = new World();
    world.scan([ok([finding("a")])]);
    world.scan([ok([finding("a")])]);
    const before = world.ledger.get("a");
    for (let i = 0; i < 5; i++)
      world.scan([
        { scope: "threads:shells", source: "threads", ok: false, error: "rate limited" },
      ]);
    expect(world.closed).toEqual([]);
    expect(world.ledger.get("a")).toEqual(before);
  });

  it("keeps a problem the source could not see either way", () => {
    const world = new World();
    world.scan([ok([finding("a")])]);
    world.scan([ok([finding("a")])]);
    for (let i = 0; i < 4; i++) world.scan([{ ...ok([]), unknownKeys: ["a"] } as ScoutScan]);
    expect(world.ledger.get("a")?.clearedAt).toBeNull();
    expect(world.closed).toEqual([]);
  });

  it("leaves other scopes alone", () => {
    const world = new World();
    const other = finding("b", { scope: "threads:prs" });
    world.scan([ok([finding("a")]), ok([other], "threads:prs")]);
    world.scan([ok([finding("a")]), ok([other], "threads:prs")]);
    expect(world.created.toSorted()).toEqual(["a", "b"]);
    // Only the shells scope reports, and it no longer lists a; b is untouched.
    world.scan([ok([])]);
    world.scan([ok([])]);
    expect(world.ledger.get("b")?.clearedAt).toBeNull();
    expect(world.ledger.get("a")?.clearedAt).not.toBeNull();
  });

  it.each(["running", "verifying", "needs_owner", "cancelled", "failed"] as const)(
    "keeps the previous %s item authoritative when a finding disappears and returns",
    (state) => {
      const world = new World();
      const scan = [ok([finding("a")])];
      world.scan(scan);
      world.scan(scan);
      const id = world.itemFor("a")!;
      world.finish(id, "running");
      world.scan([ok([])]);
      world.scan([ok([])]);
      world.finish(id, state);
      world.scan(scan);
      world.scan(scan);
      expect(world.created).toEqual(["a"]);
      expect(world.itemFor("a")).toBe(id);
    },
  );

  it("starts over when a cleared problem comes back", () => {
    const world = new World();
    world.scan([ok([finding("a")])]);
    world.scan([ok([finding("a")])]);
    world.finish(world.itemFor("a")!, "done");
    world.scan([ok([])]);
    world.scan([ok([])]);
    world.scan([ok([finding("a")])]);
    world.scan([ok([finding("a")])]);
    expect(world.created).toEqual(["a", "a"]);
    expect(world.ledger.get("a")?.openedCount).toBe(1);
  });

  it("does not reopen done work when the finding fingerprint is unchanged", () => {
    const world = new World();
    world.scan([ok([finding("a")])]);
    world.scan([ok([finding("a")])]);
    world.finish(world.itemFor("a")!, "done");
    for (let round = 0; round < 5; round++) {
      world.now += REOPEN_AFTER_DONE_MS;
      const plan = world.scan([ok([finding("a")])]);
      expect(plan.create).toEqual([]);
      expect(plan.held).toEqual([]);
    }
    expect(world.created).toEqual(["a"]);
  });

  it("tries again after a cooldown when a done finding changes fingerprint, three times at most", () => {
    const world = new World();
    world.scan([ok([finding("a")])]);
    world.scan([ok([finding("a")])]);
    world.finish(world.itemFor("a")!, "done");
    const early = world.scan([ok([finding("a", { fingerprint: "f2" })])]);
    expect(early.held).toEqual([{ key: "a", reason: "waiting_cooldown" }]);
    for (let round = 0; round < 5; round++) {
      world.now += REOPEN_AFTER_DONE_MS;
      world.scan([ok([finding("a", { fingerprint: `f${round + 2}` })])]);
      world.finish(world.itemFor("a")!, "done");
    }
    expect(world.created).toEqual(["a", "a", "a"]);
    world.now += REOPEN_AFTER_DONE_MS;
    const plan = world.scan([ok([finding("a", { fingerprint: "f99" })])]);
    expect(plan.held).toEqual([{ key: "a", reason: "keeps_coming_back" }]);
  });

  it("respects not now until the problem changes and three days pass", () => {
    const world = new World();
    world.scan([ok([finding("a")])]);
    world.scan([ok([finding("a")])]);
    world.finish(world.itemFor("a")!, "cancelled");
    world.now += REOPEN_AFTER_DISMISSED_MS * 2;
    const same = world.scan([ok([finding("a")])]);
    expect(same.held).toEqual([{ key: "a", reason: "not_now" }]);
    // Changed, and three days passed: one new item.
    world.scan([ok([finding("a", { fingerprint: "f2" })])]);
    expect(world.created).toEqual(["a", "a"]);
    // Changed, but the owner's no was recent: wait.
    const world2 = new World();
    world2.scan([ok([finding("a")])]);
    world2.scan([ok([finding("a")])]);
    world2.finish(world2.itemFor("a")!, "cancelled");
    world2.scan([ok([finding("a", { fingerprint: "f2" })])]);
    expect(world2.created).toEqual(["a"]);
    world2.now += REOPEN_AFTER_DISMISSED_MS;
    world2.scan([ok([finding("a", { fingerprint: "f2" })])]);
    expect(world2.created).toEqual(["a", "a"]);
  });

  it("caps new work per scan, per day and in total, urgent first", () => {
    const world = new World();
    const many = [
      finding("low", { priority: "low" }),
      finding("n1"),
      finding("n2"),
      finding("urgent", { priority: "urgent" }),
    ];
    world.scan([ok(many)]);
    const plan = world.scan([ok(many)]);
    expect(world.created).toEqual(["urgent", "n1"]);
    expect(plan.deferred).toEqual(["n2", "low"]);
    // The next scan picks up the rest up to the open cap of 4.
    world.scan([ok(many)]);
    expect(world.created).toEqual(["urgent", "n1", "n2", "low"]);

    const capped = new World();
    capped.scan([ok(many)]);
    const today = capped.scan([ok(many)], { createdToday: new Map([["threads", 5]]) });
    expect(today.create.map((c) => c.finding.key)).toEqual(["urgent"]);

    const full = new World();
    for (let i = 0; i < 4; i++)
      full.items.set(`open_${i}` as DirectorItemId, {
        id: `open_${i}` as DirectorItemId,
        state: "running",
        updatedAt: "2026-11-03T00:00:00.000Z",
      });
    full.scan([ok(many)]);
    expect(full.scan([ok(many)]).create).toEqual([]);

    // Questions waiting on Owner take no slot.
    const asking = new World();
    for (let i = 0; i < 4; i++)
      asking.items.set(`ask_${i}` as DirectorItemId, {
        id: `ask_${i}` as DirectorItemId,
        state: "needs_owner",
        updatedAt: "2026-11-03T00:00:00.000Z",
      });
    asking.scan([ok(many)]);
    expect(asking.scan([ok(many)]).create.map((c) => c.finding.key)).toEqual(["urgent", "n1"]);
  });

  it("closes a question for Owner that the world answered", () => {
    const world = new World();
    world.scan([ok([finding("lead")])]);
    world.scan([ok([finding("lead")])]);
    const id = world.itemFor("lead")!;
    world.finish(id, "needs_owner");
    world.scan([ok([])]);
    world.scan([ok([])]);
    expect(world.closed).toEqual([id]);
  });
});

describe("laneFor", () => {
  const agent = (id: string, routes: ReadonlyArray<string> | null, archived = false) => ({
    id,
    routes,
    archived,
  });

  it("picks the most specific route, and the Director when nothing matches", () => {
    const team = [
      agent("ops", ["source:health"]),
      agent("schedules", ["scope:health:sched*"]),
      agent("exact", ["scope:health:schedules"]),
      agent("site", ["project:project-9"]),
    ];
    const schedule = finding("s", { source: "health", scope: "health:schedules" });
    expect(laneFor(schedule, team, "director")).toBe("exact");
    expect(laneFor(schedule, team.slice(0, 2), "director")).toBe("schedules");
    expect(laneFor(schedule, team.slice(0, 1), "director")).toBe("ops");
    const sitePr = finding("p", {
      source: "health",
      scope: "health:schedules",
      projectId: "project-9" as ScoutFinding["projectId"] & string,
    });
    expect(laneFor(sitePr, team, "director")).toBe("site");
    // An agent-state entry names its project by name.
    const entry = finding("a", { scope: "threads:agent-state", project: "project-9" });
    expect(laneFor(entry, team, "director")).toBe("site");
    expect(
      laneFor(finding("x", { source: "leads", scope: "leads:probe:x" }), team, "director"),
    ).toBe("director");
    expect(
      laneFor(finding("x", { source: "leads", scope: "leads:probe:x" }), team, null),
    ).toBeNull();
  });

  it("never routes to an archived agent or one without routes, and breaks ties by id", () => {
    const schedule = finding("s", { source: "health", scope: "health:schedules" });
    expect(
      laneFor(
        schedule,
        [agent("gone", ["scope:health:schedules"], true), agent("plain", null)],
        "director",
      ),
    ).toBe("director");
    expect(
      laneFor(schedule, [agent("zed", ["source:health"]), agent("amy", ["source:health"])], "d"),
    ).toBe("amy");
    // Unknown or empty route kinds match nothing.
    expect(laneFor(schedule, [agent("odd", ["health", "project:", "scope:*"])], "d")).toBe("d");
  });

  it("treats an agent saved without archivedAt as live, so its routes match", () => {
    const pr = finding("p", { source: "threads", scope: "threads:pull-requests" });
    const platform = scoutRouteAgent({
      profile: { id: "platform", org: { routes: ["scope:threads:pull-requests"] } },
    });
    expect(platform).toEqual({
      id: "platform",
      archived: false,
      routes: ["scope:threads:pull-requests"],
    });
    expect(laneFor(pr, [platform], "director")).toBe("platform");
    expect(scoutRouteAgent({ profile: { id: "live", org: {} }, archivedAt: null })).toEqual({
      id: "live",
      archived: false,
      routes: null,
    });
    const gone = scoutRouteAgent({
      profile: { id: "gone", org: { routes: ["scope:threads:pull-requests"] } },
      archivedAt: "2026-10-31T18:29:14.826Z",
    });
    expect(gone.archived).toBe(true);
    expect(laneFor(pr, [gone], "director")).toBe("director");
  });
});

describe("scoutFindingJobKind", () => {
  it("always resolves a non-undefined jobKind for every scout source and fallback", () => {
    expect(scoutFindingJobKind(finding("pr", { source: "threads" }))).toBe("build");
    expect(scoutFindingJobKind(finding("sched", { source: "health" }))).toBe("build");
    expect(scoutFindingJobKind(finding("lead", { source: "leads" }))).toBe("copy");
    expect(scoutFindingJobKind(finding("goal", { source: "goals" }))).toBe("planning");
    expect(
      scoutFindingJobKind(
        finding("reviewed", {
          source: "health",
          review: {
            title: "Review",
            spec: "Check it",
            acceptance: [],
            expectedMinutes: 15,
          },
        }),
      ),
    ).toBe("copy");
    expect(
      scoutFindingJobKind(finding("explicit", { source: "health", jobKind: "research" })),
    ).toBe("research");
    expect(
      scoutFindingJobKind(
        finding("future", { source: "unknown-future-source" as ScoutFinding["source"] }),
      ),
    ).toBe("build");
  });
});
