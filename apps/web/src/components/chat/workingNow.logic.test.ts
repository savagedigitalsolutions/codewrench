import { NodeId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveWorkingNow,
  describeWorkingAgentsLine,
  describeWorkingNowCounts,
  describeWorkingNowState,
  workingNowFallbackStep,
  formatUpdatedAgo,
  oneLine,
  WORKING_NOW_STALL_MS,
  workingAgentsLineProviders,
  type WorkingNowChildShell,
  type WorkingNowSubagent,
} from "./workingNow.logic";

const now = Date.parse("2026-10-24T08:00:00Z");
const at = (msAgo: number) => DateTime.makeUnsafe(now - msAgo);
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();

const subagent = (overrides: Partial<WorkingNowSubagent> = {}): WorkingNowSubagent => ({
  id: NodeId.make("node-1"),
  title: "Delivery outcomes",
  prompt: "Report delivery outcomes",
  childThreadId: null,
  status: "running",
  updatedAt: at(30_000),
  ...overrides,
});
const child = (overrides: Partial<WorkingNowChildShell> = {}): WorkingNowChildShell => ({
  id: ThreadId.make("child-1"),
  title: "Commercial relevance",
  updatedAt: iso(40_000),
  runtime: { status: "running" },
  latestRun: { status: "running" },
  source: { latestVisibleMessage: null },
  ...overrides,
});
const derive = (input: Partial<Parameters<typeof deriveWorkingNow>[0]> = {}) =>
  deriveWorkingNow({
    subagents: [],
    childThreadIds: [],
    pendingBackgroundTasks: [],
    shellsById: new Map(),
    connectionConfirmed: true,
    now,
    ...input,
  });

describe("deriveWorkingNow", () => {
  it("shows a running subagent that has no thread yet", () => {
    const result = derive({ subagents: [subagent({ progress: "Reading the CRM\nexport" })] });
    expect(result.helpers).toEqual([
      {
        key: "subagent:node-1",
        kind: "agent",
        state: "running",
        title: "Delivery outcomes",
        latestStep: "Reading the CRM",
        updatedAtMs: now - 30_000,
        childThreadId: null,
        providerInstanceId: null,
      },
    ]);
    expect(result.stalled).toEqual([]);
  });

  it("takes a helper's provider from its own thread, else the parent's for threadless work", () => {
    const result = derive({
      parentProviderInstanceId: "claudeAgent",
      subagents: [
        subagent({ id: NodeId.make("n-own"), childThreadId: ThreadId.make("child-1") }),
        subagent({ id: NodeId.make("n-bare"), title: "Bare" }),
      ],
      shellsById: new Map([
        [
          ThreadId.make("child-1"),
          child({ runtime: { status: "running", providerInstanceId: "codex" } }),
        ],
      ]),
    });
    expect(result.helpers.map((helper) => helper.providerInstanceId)).toEqual([
      "codex",
      "claudeAgent",
    ]);
  });

  it("knows no provider when neither the thread nor the parent says", () => {
    expect(derive({ subagents: [subagent()] }).helpers[0]?.providerInstanceId).toBeNull();
  });

  it.each(["record", "lineage", "roster"] as const)(
    "keeps asynchronous child attention through %s",
    (source) => {
      const shell = child({ hasPendingUserInput: true, hasBlockingUserInput: false });
      const input = {
        shellsById: new Map([[shell.id, shell]]),
        subagents: source === "record" ? [subagent({ childThreadId: shell.id })] : [],
        childThreadIds: source === "lineage" ? [shell.id] : [],
        pendingBackgroundTasks:
          source === "roster"
            ? [{ taskId: "task", kind: "subagent" as const, childThreadId: shell.id }]
            : [],
      };
      expect(derive(input).helpers).toMatchObject([{ state: "running", needsInput: true }]);
      expect(derive({ ...input, connectionConfirmed: false }).helpers).toMatchObject([
        { state: "unconfirmed" },
      ]);
      expect(derive({ ...input, connectionConfirmed: false }).helpers[0]?.needsInput).not.toBe(
        true,
      );
    },
  );

  it("uses the child's newest message", () => {
    const shell = child({
      source: { latestVisibleMessage: { text: "Opened PR #1445", updatedAt: at(10_000) } },
    });
    const result = derive({
      subagents: [subagent({ childThreadId: shell.id, title: null, updatedAt: at(90_000) })],
      shellsById: new Map([[shell.id, shell]]),
    });
    expect(result.helpers[0]).toMatchObject({
      title: "Commercial relevance",
      latestStep: "Opened PR #1445",
      updatedAtMs: now - 10_000,
      childThreadId: shell.id,
    });
  });

  it("drops finished helpers and lists graph children and roster tasks once", () => {
    const running = child();
    const finished = child({
      id: ThreadId.make("child-2"),
      runtime: { status: "idle" },
      latestRun: { status: "completed" },
    });
    const result = derive({
      subagents: [
        subagent({ status: "completed" }),
        subagent({ id: NodeId.make("node-2"), childThreadId: running.id }),
      ],
      childThreadIds: [running.id, finished.id],
      pendingBackgroundTasks: [
        { taskId: "task-1", kind: "subagent", childThreadId: running.id },
        { taskId: "task-2", kind: "subagent", description: "Delivery outcomes" },
        { taskId: "task-3", kind: "command", description: "bun test --watch" },
      ],
      shellsById: new Map([
        [running.id, running],
        [finished.id, finished],
      ]),
    });
    expect(result.helpers.map((helper) => helper.key)).toEqual([
      "subagent:node-2",
      "task:task-2",
      "task:task-3",
    ]);
  });

  it.each(["completed", "failed", "interrupted"])(
    "does not revive a %s child from a stale roster",
    (status) => {
      const shell = child({ runtime: { status: "idle" }, latestRun: { status } });
      expect(
        derive({
          subagents: [subagent({ childThreadId: shell.id })],
          childThreadIds: [shell.id],
          pendingBackgroundTasks: [{ taskId: "stale", kind: "subagent", childThreadId: shell.id }],
          shellsById: new Map([[shell.id, shell]]),
        }).helpers,
      ).toEqual([]);
    },
  );

  // 2026-11-12: a Claude background subagent kept running after the turn that launched it ended.
  // The header said "Working" but no line named it: its thread never has runs of its own.
  describe("provider-native subagent threads", () => {
    const native = (): WorkingNowChildShell =>
      child({
        id: ThreadId.make("native-child"),
        title: "Suite capability gap audit",
        runtime: { status: "idle" },
        latestRun: null,
        source: {
          latestVisibleMessage: null,
          creationSource: "provider",
          lineage: { relationshipToParent: "subagent" },
        },
      });
    const deriveNative = (
      status: WorkingNowSubagent["status"] | null,
      rosterState: "running" | null | undefined = undefined,
    ) => {
      const shell = native();
      return derive({
        subagents:
          status === null
            ? []
            : [subagent({ title: "Suite capability gap audit", childThreadId: shell.id, status })],
        childThreadIds: [shell.id],
        pendingBackgroundTasks: [
          {
            taskId: "a20b36a21b272585e",
            kind: "subagent",
            description: "Suite capability gap audit",
            childThreadId: shell.id,
            ...(rosterState === undefined ? {} : { state: rosterState }),
          },
        ],
        shellsById: new Map([[shell.id, shell]]),
      }).helpers;
    };

    it("shows one running subagent after its launching turn ended", () => {
      expect(deriveNative("running")).toMatchObject([
        {
          key: "subagent:node-1",
          kind: "agent",
          state: "running",
          title: "Suite capability gap audit",
          childThreadId: ThreadId.make("native-child"),
        },
      ]);
    });

    it("shows it from the provider roster when there is no record", () => {
      expect(deriveNative(null)).toMatchObject([
        { key: "task:a20b36a21b272585e", state: "running" },
      ]);
    });

    it.each(["completed", "cancelled", "failed"] as const)(
      "shows nothing once the subagent is %s, even with a stale roster entry",
      (status) => {
        expect(deriveNative(status, "running")).toEqual([]);
      },
    );

    it("claims nothing while the environment is not connected", () => {
      const shell = native();
      expect(
        derive({
          connectionConfirmed: false,
          subagents: [subagent({ childThreadId: shell.id })],
          shellsById: new Map([[shell.id, shell]]),
        }).helpers,
      ).toMatchObject([{ state: "unconfirmed" }]);
    });
  });

  // 2026-10-27: each helper is judged on its own time; one busy helper never hides a stuck one.
  it("flags each quiet running helper on its own", () => {
    const quiet = subagent({ updatedAt: at(WORKING_NOW_STALL_MS) });
    expect(derive({ subagents: [quiet] }).stalled).toEqual(["subagent:node-1"]);
    expect(
      derive({
        subagents: [quiet, subagent({ id: NodeId.make("node-2"), updatedAt: at(60_000) })],
      }).stalled,
    ).toEqual(["subagent:node-1"]);
    // Nothing reports a time: unknown, not stalled.
    expect(
      derive({ pendingBackgroundTasks: [{ taskId: "task", kind: "background_task" }] }).stalled,
    ).toEqual([]);
    // A threadless task's own report counts.
    const task = derive({
      pendingBackgroundTasks: [
        { taskId: "dl", kind: "command", description: "Download", updatedAt: iso(20 * 60_000) },
      ],
    });
    expect(task.helpers[0]?.updatedAtMs).toBe(now - 20 * 60_000);
    expect(task.stalled).toEqual(["task:dl"]);
    // Waiting or queued work is not "quiet"; it is waiting.
    expect(
      derive({ subagents: [subagent({ status: "pending", updatedAt: at(WORKING_NOW_STALL_MS) })] })
        .stalled,
    ).toEqual([]);
  });

  it("counts commands as background tasks and agents as agents", () => {
    const { helpers } = derive({
      subagents: [subagent()],
      pendingBackgroundTasks: [
        {
          taskId: "buw3ycubv",
          kind: "command",
          description: "Download and measure Jens and Colin after Marc",
        },
        { taskId: "watch", kind: "monitor" },
      ],
    });
    expect(helpers.map((helper) => [helper.kind, helper.state])).toEqual([
      ["agent", "running"],
      ["background_task", "running"],
      ["background_task", "running"],
    ]);
    expect(describeWorkingNowCounts(helpers)).toBe("1 agent running · 2 background tasks running");
    expect(describeWorkingNowCounts(helpers.slice(1, 2))).toBe("1 background task running");
    expect(describeWorkingNowCounts([...helpers, { kind: "agent", state: "queued" }])).toBe(
      "1 agent running · 2 background tasks running · 1 agent queued",
    );
  });

  it("names queued, waiting and blocked helpers instead of calling them running", () => {
    const blocked = child({
      id: ThreadId.make("blocked"),
      hasPendingUserInput: true,
      runtime: { status: "waiting" },
    });
    const queued = child({
      id: ThreadId.make("queued"),
      runtime: { status: "queued" },
      latestRun: { status: "queued" },
    });
    const { helpers } = derive({
      subagents: [
        subagent({ status: "pending" }),
        subagent({ id: NodeId.make("node-2"), status: "waiting" }),
      ],
      childThreadIds: [blocked.id, queued.id],
      shellsById: new Map([
        [blocked.id, blocked],
        [queued.id, queued],
      ]),
    });
    expect(helpers.map((helper) => helper.state)).toEqual([
      "queued",
      "waiting",
      "needs-input",
      "queued",
    ]);
    expect(workingNowFallbackStep("queued")).toBe("Queued, not started");
    // No progress yet is said plainly, never "Starting…".
    expect(workingNowFallbackStep("running")).toBe("No progress reported yet");
  });

  it("keeps the details but claims nothing while the environment is not connected", () => {
    const shell = child({
      source: { latestVisibleMessage: { text: "Measured 30 reels", updatedAt: at(10_000) } },
    });
    const { helpers, stalled } = derive({
      connectionConfirmed: false,
      subagents: [subagent({ childThreadId: shell.id, updatedAt: at(WORKING_NOW_STALL_MS) })],
      pendingBackgroundTasks: [{ taskId: "cmd", kind: "command", description: "Download" }],
      shellsById: new Map([[shell.id, shell]]),
    });
    expect(helpers.map((helper) => [helper.state, helper.latestStep])).toEqual([
      ["unconfirmed", "Measured 30 reels"],
      ["unconfirmed", null],
    ]);
    expect(stalled).toEqual([]);
    expect(describeWorkingNowState("unconfirmed")).toBe("Status unavailable until reconnected");
  });
});

describe("working-now text", () => {
  it("keeps one line and reports age in short units", () => {
    expect(oneLine("\n  first   line \nsecond")).toBe("first line");
    expect(oneLine("x".repeat(400))).toHaveLength(160);
    expect(formatUpdatedAgo(now - 40_000, now)).toBe("updated 40s ago");
    expect(formatUpdatedAgo(now - 16 * 60_000, now)).toBe("updated 16m ago");
    expect(formatUpdatedAgo(null, now)).toBeNull();
  });
});

describe("describeWorkingAgentsLine", () => {
  const helper = (kind: "agent" | "background_task", state: "running" | "queued" | "unconfirmed") =>
    ({ kind, state }) as const;

  it("counts agents and says Working while one is confirmed running", () => {
    expect(
      describeWorkingAgentsLine([
        helper("agent", "running"),
        helper("agent", "queued"),
        helper("agent", "running"),
      ]),
    ).toEqual({ lead: "Working", counts: "3 agents", running: true });
  });

  it("uses the singular", () => {
    expect(describeWorkingAgentsLine([helper("agent", "running")]).counts).toBe("1 agent");
  });

  it("calls tasks background tasks when there are no agents", () => {
    expect(
      describeWorkingAgentsLine([
        helper("background_task", "running"),
        helper("background_task", "running"),
      ]).counts,
    ).toBe("2 background tasks");
  });

  it("lists both when mixed", () => {
    expect(
      describeWorkingAgentsLine([
        helper("agent", "running"),
        helper("agent", "running"),
        helper("background_task", "running"),
      ]).counts,
    ).toBe("2 agents, 1 task");
  });

  it("claims nothing when no helper is confirmed running", () => {
    expect(
      describeWorkingAgentsLine([helper("agent", "queued"), helper("agent", "unconfirmed")]),
    ).toEqual({ lead: "Background work", counts: "2 agents", running: false });
  });
});

describe("workingAgentsLineProviders", () => {
  it("keeps one entry per provider, in order, at most three", () => {
    const helpers = ["a", "b", "a", "c", "d"].map((providerInstanceId) => ({ providerInstanceId }));
    expect(workingAgentsLineProviders(helpers)).toEqual({
      instanceIds: ["a", "b", "c"],
      hasUnknown: false,
    });
  });

  it("notes helpers whose provider is unknown", () => {
    expect(
      workingAgentsLineProviders([{ providerInstanceId: null }, { providerInstanceId: "a" }]),
    ).toEqual({ instanceIds: ["a"], hasUnknown: true });
  });
});
