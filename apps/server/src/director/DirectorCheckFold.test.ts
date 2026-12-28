import { assert, describe, it } from "@effect/vitest";
import type {
  DirectorInitiativeId,
  DirectorItemId,
  DirectorItemState,
  DirectorJobKind,
  ProjectId,
} from "@t3tools/contracts";

import {
  computeDailySplit,
  duplicateOpenCheckMessage,
  findOpenDuplicateCheck,
  MISSING_TARGET_NUMBER_WARNING,
  resolveTargetNumber,
  type DailySplitItem,
  type DuplicateOpenCheckCandidate,
  type DuplicateOpenCheckDependency,
  type LaneOrgInfo,
} from "./DirectorCheckFold.ts";

const itemId = (value: string) => value as DirectorItemId;
const initId = (value: string) => value as DirectorInitiativeId;
const projId = (value: string) => value as ProjectId;

const makeDep = (
  overrides: Partial<DuplicateOpenCheckDependency> = {},
): DuplicateOpenCheckDependency => ({
  id: itemId("item_build001"),
  title: "Fix retry timer backoff",
  spec: "Adjust retry backoff schedule in the worker loop.",
  laneAgentId: "org:platform-engineering",
  ...overrides,
});

const makeCandidate = (
  overrides: Partial<DuplicateOpenCheckCandidate> = {},
): DuplicateOpenCheckCandidate => ({
  id: itemId("item_rev001"),
  initiativeId: null,
  projectId: projId("proj_app"),
  laneAgentId: "org:platform-engineering",
  state: "queued",
  jobKind: "review",
  dependsOn: [itemId("item_build001")],
  ...overrides,
});

const checkText = {
  title: "Review the retry timer fix",
  spec: "Read the diff and run its tests.",
};

describe("DirectorCheckFold", () => {
  describe("findOpenDuplicateCheck", () => {
    it("returns an existing queued review and says the new one was not saved", () => {
      {
        const existing = makeCandidate({ state: "queued" });
        const found = findOpenDuplicateCheck({
          callerLaneAgentId: "org:platform-engineering",
          laneAgentId: "org:platform-engineering",
          projectId: projId("proj_app"),
          initiativeId: null,
          jobKind: "review",
          ...checkText,
          dependsOn: [itemId("item_build001")],
          dependency: makeDep(),
          candidates: [existing],
        });
        assert.equal(found?.id, existing.id);
        const message = duplicateOpenCheckMessage(existing.id);
        assert.include(message, "Nothing was created and this spec was not saved");
        assert.include(message, `update ${existing.id} instead of cancelling it`);
      }
    });

    it("never matches a review that has started or ended", () => {
      for (const state of [
        "running",
        "verifying",
        "done",
        "needs_owner",
        "failed",
        "cancelled",
      ] as ReadonlyArray<DirectorItemState>) {
        const found = findOpenDuplicateCheck({
          callerLaneAgentId: "org:platform-engineering",
          laneAgentId: "org:platform-engineering",
          projectId: projId("proj_app"),
          initiativeId: null,
          jobKind: "review",
          ...checkText,
          dependsOn: [itemId("item_build001")],
          dependency: makeDep(),
          candidates: [makeCandidate({ state })],
        });
        assert.isNull(found);
      }
    });

    it("skips non-review job kinds, including build items titled Verify CI and Merge", () => {
      for (const jobKind of [
        "build",
        "research",
        "sweep",
        "copy",
        "planning",
        null,
      ] as ReadonlyArray<DirectorJobKind | null>) {
        const found = findOpenDuplicateCheck({
          callerLaneAgentId: "org:platform-engineering",
          laneAgentId: "org:platform-engineering",
          projectId: projId("proj_app"),
          initiativeId: null,
          jobKind,
          ...checkText,
          dependsOn: [itemId("item_build001")],
          dependency: makeDep(),
          candidates: [makeCandidate()],
        });
        assert.isNull(found);
      }
    });

    it("skips when dependsOn is empty or has multiple items", () => {
      assert.isNull(
        findOpenDuplicateCheck({
          callerLaneAgentId: "org:platform-engineering",
          laneAgentId: "org:platform-engineering",
          projectId: projId("proj_app"),
          initiativeId: null,
          jobKind: "review",
          ...checkText,
          dependsOn: [],
          dependency: makeDep(),
          candidates: [makeCandidate()],
        }),
      );
      assert.isNull(
        findOpenDuplicateCheck({
          callerLaneAgentId: "org:platform-engineering",
          laneAgentId: "org:platform-engineering",
          projectId: projId("proj_app"),
          initiativeId: null,
          jobKind: "review",
          ...checkText,
          dependsOn: [itemId("item_build001"), itemId("item_build002")],
          dependency: makeDep(),
          candidates: [makeCandidate()],
        }),
      );
    });

    it("requires same lane, same project, and same initiative when both have one", () => {
      const base = {
        callerLaneAgentId: "org:platform-engineering",
        laneAgentId: "org:platform-engineering",
        projectId: projId("proj_app"),
        initiativeId: initId("init_1"),
        jobKind: "review" as const,
        ...checkText,
        dependsOn: [itemId("item_build001")],
        dependency: makeDep(),
      };
      // Different lane -> no match.
      assert.isNull(
        findOpenDuplicateCheck({
          ...base,
          candidates: [
            makeCandidate({ laneAgentId: "org:system-auditor", initiativeId: initId("init_1") }),
          ],
        }),
      );
      // Different project -> no match.
      assert.isNull(
        findOpenDuplicateCheck({
          ...base,
          candidates: [
            makeCandidate({ projectId: projId("proj_other"), initiativeId: initId("init_1") }),
          ],
        }),
      );
      // Different initiative when both have one -> no match.
      assert.isNull(
        findOpenDuplicateCheck({
          ...base,
          candidates: [makeCandidate({ initiativeId: initId("init_2") })],
        }),
      );
      // Candidate has null initiative -> matches.
      assert.equal(
        findOpenDuplicateCheck({
          ...base,
          candidates: [makeCandidate({ initiativeId: null })],
        })?.id,
        itemId("item_rev001"),
      );
      // Incoming has null initiative -> matches.
      assert.equal(
        findOpenDuplicateCheck({
          ...base,
          initiativeId: null,
          candidates: [makeCandidate({ initiativeId: initId("init_1") })],
        })?.id,
        itemId("item_rev001"),
      );
    });

    it("skips when caller is missing (no filer) or caller/item lane is private (Finance and Admin)", () => {
      // No filer -> skip.
      assert.isNull(
        findOpenDuplicateCheck({
          callerLaneAgentId: null,
          laneAgentId: "org:platform-engineering",
          projectId: projId("proj_app"),
          initiativeId: null,
          jobKind: "review",
          ...checkText,
          dependsOn: [itemId("item_build001")],
          dependency: makeDep(),
          candidates: [makeCandidate()],
        }),
      );
      // Private caller -> skip.
      assert.isNull(
        findOpenDuplicateCheck({
          callerLaneAgentId: "org:finance-admin",
          laneAgentId: "org:platform-engineering",
          projectId: projId("proj_app"),
          initiativeId: null,
          jobKind: "review",
          ...checkText,
          dependsOn: [itemId("item_build001")],
          dependency: makeDep(),
          candidates: [makeCandidate()],
        }),
      );
      // Private item lane -> skip.
      assert.isNull(
        findOpenDuplicateCheck({
          callerLaneAgentId: "org:platform-engineering",
          laneAgentId: "org:finance-admin",
          projectId: projId("proj_app"),
          initiativeId: null,
          jobKind: "review",
          ...checkText,
          dependsOn: [itemId("item_build001")],
          dependency: makeDep(),
          candidates: [makeCandidate({ laneAgentId: "org:finance-admin" })],
        }),
      );
    });

    it("skips when the dependency is unknown, private, hard-stop, sign-in, or data-migration work", () => {
      const checkWithDep = (dependency: DuplicateOpenCheckDependency | null) =>
        findOpenDuplicateCheck({
          callerLaneAgentId: "org:platform-engineering",
          laneAgentId: "org:platform-engineering",
          projectId: projId("proj_app"),
          initiativeId: null,
          jobKind: "review",
          ...checkText,
          dependsOn: [itemId("item_build001")],
          dependency,
          candidates: [makeCandidate()],
        });

      // Unknown dependency -> unsure -> skip.
      assert.isNull(checkWithDep(null));
      // Private dependency -> skip.
      assert.isNull(checkWithDep(makeDep({ laneAgentId: "org:finance-admin" })));
      // Hard-stop dependency (client email / secret / delete / approved hard stop).
      assert.isNull(
        checkWithDep(
          makeDep({
            title: "Send invoice reminder email to client",
            spec: "Send email to the client with updated payment link.",
          }),
        ),
      );
      assert.isNull(checkWithDep(makeDep({ questionKind: "allow" })));
      assert.isNull(checkWithDep(makeDep({ hardStopApprovedAt: "2026-12-22T12:00:00.000Z" })));
      // Sign-in dependency.
      assert.isNull(
        checkWithDep(
          makeDep({
            title: "Fix OAuth sign-in callback redirect",
            spec: "Preserve state cookie during Google sign-in.",
          }),
        ),
      );
      // Data-migration dependency.
      assert.isNull(
        checkWithDep(
          makeDep({
            title: "Run SQLite data migration for thread records",
            spec: "Backfill missing project_id values across existing rows.",
          }),
        ),
      );
    });

    it("skips when the new check's own text is hard-stop, sign-in, or data-migration work", () => {
      const checkWithText = (text: { readonly title: string; readonly spec: string }) =>
        findOpenDuplicateCheck({
          callerLaneAgentId: "org:platform-engineering",
          laneAgentId: "org:platform-engineering",
          projectId: projId("proj_app"),
          initiativeId: null,
          jobKind: "review",
          ...text,
          dependsOn: [itemId("item_build001")],
          dependency: makeDep(),
          candidates: [makeCandidate()],
        });

      assert.equal(checkWithText(checkText)?.id, itemId("item_rev001"));
      for (const spec of [
        "Send email to the client with the result.",
        "Check the OAuth callback still keeps its state cookie.",
        "Check the database migration keeps every row.",
      ]) {
        assert.isNull(checkWithText({ ...checkText, spec }), spec);
      }
    });

    it("skips a request to another department's lane, even when that lane has one queued", () => {
      assert.isNull(
        findOpenDuplicateCheck({
          callerLaneAgentId: "org:growth-engineering",
          laneAgentId: "org:platform-engineering",
          projectId: projId("proj_app"),
          initiativeId: null,
          jobKind: "review",
          ...checkText,
          dependsOn: [itemId("item_build001")],
          dependency: makeDep(),
          candidates: [makeCandidate()],
        }),
      );
    });
  });

  describe("resolveTargetNumber", () => {
    it("accepts explicit targetNumber field", () => {
      const res = resolveTargetNumber({
        targetNumber: "bookings",
        spec: "Whatever spec.",
      });
      assert.deepEqual(res, { number: "bookings", source: "field", warning: null });
    });

    it("accepts an exact Moves: <known number> line in the spec", () => {
      for (const expected of [
        "bookings",
        "cash",
        "proposals",
        "clients",
        "delivery time",
        "reliability",
      ] as const) {
        const res = resolveTargetNumber({
          targetNumber: null,
          spec: `Ship the change cleanly.\nMoves: ${expected}\nNo extras.`,
        });
        assert.deepEqual(res, { number: expected, source: "spec", warning: null });
      }
    });

    it("does not guess from loose words like clients, cash, reliable, or proposal", () => {
      for (const spec of [
        "Help clients read the dashboard faster.",
        "Make the worker loop more reliable under load.",
        "Clean up cash register icons and proposal templates.",
        "Moves: cash flow and bookings",
        "Target metric: reliability",
      ]) {
        const res = resolveTargetNumber({
          targetNumber: null,
          spec,
        });
        assert.isNull(res.number);
        assert.isNull(res.source);
        assert.equal(res.warning, MISSING_TARGET_NUMBER_WARNING);
      }
    });
  });

  describe("computeDailySplit", () => {
    it("makes shown percentages add to 100 for any non-empty day and excludes Finance", () => {
      const orgs = new Map<string, LaneOrgInfo>([
        ["org:growth-sales", { key: "growth-sales", department: "Sales" }],
        [
          "org:platform-engineering",
          { key: "platform-engineering", department: "Platform Engineering" },
        ],
        ["org:client-services", { key: "client-services", department: "Client Services" }],
        ["org:system-auditor", { key: "system-auditor", department: "System Auditing" }],
        [
          "org:research-improvement",
          { key: "research-improvement", department: "Research and Improvement" },
        ],
        ["org:finance-admin", { key: "finance-admin", department: "Finance" }],
      ]);

      // 6 non-finance items across 5 buckets: naive Math.round would be 17+17+17+33+17 = 101%.
      // Plus 2 finance items that must be excluded completely.
      const items: ReadonlyArray<DailySplitItem> = [
        {
          title: "Follow up proposal lead",
          spec: "",
          laneAgentId: "org:growth-sales",
          jobKind: "copy",
        },
        {
          title: "Ship retry fix",
          spec: "",
          laneAgentId: "org:platform-engineering",
          jobKind: "build",
        },
        {
          title: "Review retry fix PR #12",
          spec: "",
          laneAgentId: "org:platform-engineering",
          jobKind: "review",
        },
        {
          title: "Check portal onboarding",
          spec: "",
          laneAgentId: "org:client-services",
          jobKind: "sweep",
        },
        {
          title: "Audit stale cron drift",
          spec: "",
          laneAgentId: "org:system-auditor",
          jobKind: "research",
        },
        {
          title: "Test funnel copy trial",
          spec: "",
          laneAgentId: "org:research-improvement",
          jobKind: "research",
        },
        {
          title: "Reconcile private payroll",
          spec: "",
          laneAgentId: "org:finance-admin",
          jobKind: "review",
        },
        {
          title: "Review tax filing",
          spec: "",
          laneAgentId: "org:finance-admin",
          jobKind: "review",
        },
      ];

      const split = computeDailySplit(items, orgs);
      assert.equal(split.total, 6);
      assert.equal(split.checks, 3);
      assert.equal(split.checkSharePct, 50);
      const sum =
        split.actualPct.revenue +
        split.actualPct.engineering +
        split.actualPct.operations +
        split.actualPct.quality +
        split.actualPct.discovery;
      assert.equal(sum, 100);
      assert.include(split.line, "Daily split (6 done):");

      // 3-way tie (1/3 each): naive Math.round would sum to 99%; Hamilton sums to 100%.
      const threeWay = computeDailySplit(items.slice(0, 3), orgs);
      assert.equal(
        threeWay.actualPct.revenue +
          threeWay.actualPct.engineering +
          threeWay.actualPct.operations +
          threeWay.actualPct.quality +
          threeWay.actualPct.discovery,
        100,
      );

      // Empty day -> all zeros.
      const empty = computeDailySplit([], orgs);
      assert.equal(empty.total, 0);
      assert.deepEqual(empty.actualPct, {
        revenue: 0,
        engineering: 0,
        operations: 0,
        quality: 0,
        discovery: 0,
      });
    });
  });
});
