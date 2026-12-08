import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { applyShellStreamEvent } from "./shellReducer.ts";
import { findQuestionThread, resolveSessionStatus } from "./sessionStatus.ts";
import { createEnvironmentThreadShellAtoms } from "./threadShell.ts";

// Every fixture is stamped at v2Now, so pin the status clock there: these tests are about
// roster reconciliation, not about how long a session may go quiet. Staleness has its own
// tests in sessionStatus.test.ts.
const fixtureNowMs = Date.parse("2026-06-20T00:00:00.000Z");

const environmentId = EnvironmentId.make("environment-v2");
const remoteEnvironmentId = EnvironmentId.make("remote-environment-v2");
const otherProjectId = ProjectId.make("other-project");

function makeHarness(environmentIds: ReadonlyArray<EnvironmentId> = [environmentId]) {
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(v2ShellSnapshot),
  );
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map(
      environmentIds.map((id) => [
        id,
        {
          target: new PrimaryConnectionTarget({
            environmentId: id,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  });
  return {
    registry: AtomRegistry.make(),
    snapshotAtom,
    catalogValueAtom,
    threads: createEnvironmentThreadShellAtoms({ catalogValueAtom, snapshotAtom }),
  };
}

describe("v2 thread shell lists", () => {
  it("reconciles stale rosters across every list and direct read, scoped to the environment", () => {
    const { registry, threads, snapshotAtom } = makeHarness([environmentId, remoteEnvironmentId]);
    const childId = ThreadId.make("helper");
    const parent = {
      ...v2ThreadShell,
      status: "completed" as const,
      activityRunStatus: null,
      pendingBackgroundTasks: [
        { taskId: "delegation", kind: "subagent" as const, childThreadId: childId },
      ],
    };
    const helper = {
      ...v2ThreadShell,
      latestRunId: RunId.make("child-run"),
      id: childId,
      status: "queued" as const,
      activityRunStatus: null,
    };
    const snapshot = { ...v2ShellSnapshot, threads: [parent, helper] };
    registry.set(snapshotAtom(environmentId), snapshot);
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...snapshot,
      threads: [parent, { ...helper, status: "running" }],
    });
    const direct = threads.threadShellAtom({ environmentId, threadId: parent.id });
    const dispose = registry.mount(direct);
    const project = threads.threadShellsForProjectRefsAtom([
      { environmentId, projectId: parent.projectId },
    ]);
    const resolve = (value: import("./models.ts").EnvironmentThreadShell) =>
      resolveSessionStatus({ ...value, connectionConfirmed: true, nowMs: fixtureNowMs });
    expect(resolve(registry.get(direct)!)).toMatchObject({ isSpinning: false, kind: "queued" });
    for (const atom of [threads.threadShellsAtom, threads.navigationThreadShellsAtom, project]) {
      const value = registry
        .get(atom)
        .find((shell) => shell.environmentId === environmentId && shell.id === parent.id)!;
      expect(value).toBe(registry.get(direct));
    }
    expect(
      resolve(
        registry.get(
          threads.threadShellAtom({ environmentId: remoteEnvironmentId, threadId: parent.id }),
        )!,
      ).isSpinning,
    ).toBe(true);
    registry.set(snapshotAtom(environmentId), {
      ...snapshot,
      threads: [parent, { ...helper, status: "failed" }],
    });
    expect(resolve(registry.get(direct)!)).toMatchObject({ isSpinning: false, kind: "idle" });
    registry.set(snapshotAtom(environmentId), {
      ...snapshot,
      threads: [
        parent,
        {
          ...helper,
          status: "waiting",
          pendingRuntimeRequest: {
            id: "request" as never,
            kind: "user_input",
            createdAt: helper.updatedAt,
          },
        },
      ],
    });
    expect(resolve(registry.get(direct)!)).toMatchObject({ isSpinning: false, needsInput: true });
    dispose();
    registry.dispose();
  });

  // 2026-11-12: a Claude background subagent's thread never gets runs, so it always looks idle.
  // The provider's roster entry is what says it is still working.
  it("keeps a provider-native subagent the roster still lists, and nothing it does not", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const childId = ThreadId.make("native-child");
    const native = {
      ...v2ThreadShell,
      id: childId,
      createdBy: "agent" as const,
      creationSource: "provider" as const,
      lineage: {
        rootThreadId: v2ThreadShell.id,
        parentThreadId: v2ThreadShell.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const parent = (listed: boolean) => ({
      ...v2ThreadShell,
      status: "completed" as const,
      activityRunStatus: null,
      pendingBackgroundTasks: listed
        ? [{ taskId: "a20b36a21b272585e", kind: "subagent" as const, childThreadId: childId }]
        : [],
    });
    const direct = threads.threadShellAtom({ environmentId, threadId: v2ThreadShell.id });
    const dispose = registry.mount(direct);
    const resolve = () =>
      resolveSessionStatus({
        ...registry.get(direct)!,
        connectionConfirmed: true,
        nowMs: fixtureNowMs,
      });
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [parent(true), native],
    });
    expect(resolve()).toMatchObject({ isSpinning: true });
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [parent(false), native],
    });
    expect(resolve()).toMatchObject({ isSpinning: false, kind: "idle" });
    dispose();
    registry.dispose();
  });

  it("recovers resumed lineage children without changing source order or counting forks", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = { ...v2ThreadShell, pendingBackgroundTasks: [] };
    const helper = {
      ...root,
      id: ThreadId.make("resumed"),
      latestRunId: RunId.make("resumed-run"),
      status: "running" as const,
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const fork = {
      ...helper,
      id: ThreadId.make("fork"),
      lineage: { ...helper.lineage, relationshipToParent: "fork" as const },
    };
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, helper, fork],
    });
    const shells = registry.get(threads.threadShellsAtom);
    expect(shells.map((shell) => shell.id)).toEqual([root.id, helper.id, fork.id]);
    expect(
      resolveSessionStatus({ ...shells[0]!, connectionConfirmed: true, nowMs: fixtureNowMs }),
    ).toMatchObject({
      isSpinning: true,
      activeAgentCount: 1,
    });
    registry.dispose();
  });

  it.each([false, true])(
    "preserves child attention alongside live execution (blocking=%s)",
    (executionBlocked) => {
      const { registry, threads, snapshotAtom } = makeHarness();
      const root = v2ThreadShell;
      const helper = {
        ...root,
        id: ThreadId.make("question"),
        latestRunId: RunId.make("question-run"),
        status: "running" as const,
        lineage: {
          ...root.lineage,
          parentThreadId: root.id,
          relationshipToParent: "subagent" as const,
        },
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("question"),
          kind: "user_input" as const,
          createdAt: root.updatedAt,
          executionBlocked,
        },
        pendingBackgroundTasks: executionBlocked
          ? [{ kind: "command" as const, taskId: "live-command" }]
          : [],
      };
      registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, helper] });
      const shell = registry.get(threads.threadShellAtom({ environmentId, threadId: root.id }))!;
      expect(shell.pendingBackgroundTasks).toMatchObject([{ state: "running", needsInput: true }]);
      expect(
        resolveSessionStatus({ ...shell, connectionConfirmed: true, nowMs: fixtureNowMs }),
      ).toMatchObject({
        needsInput: true,
        isSpinning: true,
      });
      expect(resolveSessionStatus({ ...shell, connectionConfirmed: false })).toMatchObject({
        needsInput: false,
        isSpinning: false,
      });
      registry.dispose();
    },
  );

  it.each(["failed", "interrupted"] as const)(
    "retains queued and waiting descendants under a %s child",
    (outcome) => {
      const { registry, threads, snapshotAtom } = makeHarness();
      const root = v2ThreadShell;
      const helper = {
        ...root,
        id: ThreadId.make("middle"),
        latestRunId: RunId.make("middle-run"),
        status: outcome,
        lineage: {
          ...root.lineage,
          parentThreadId: root.id,
          relationshipToParent: "subagent" as const,
        },
      };
      const direct = threads.threadShellAtom({ environmentId, threadId: root.id });
      const dispose = registry.mount(direct);
      for (const state of ["queued", "waiting"] as const) {
        const grandchild = {
          ...helper,
          id: ThreadId.make("grandchild"),
          status: state,
          lineage: { ...helper.lineage, parentThreadId: helper.id },
        };
        registry.set(snapshotAtom(environmentId), {
          ...v2ShellSnapshot,
          threads: [root, helper, grandchild],
        });
        expect(
          resolveSessionStatus({ ...registry.get(direct)!, connectionConfirmed: true }),
        ).toMatchObject({ kind: state, isSpinning: false });
      }
      dispose();
      registry.dispose();
    },
  );

  it("keeps cyclic and shared descendant shells stable across unrelated updates", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const a = {
      ...v2ThreadShell,
      id: ThreadId.make("a"),
      pendingBackgroundTasks: [
        { kind: "subagent" as const, taskId: "b", childThreadId: ThreadId.make("b") },
      ],
    };
    const b = {
      ...a,
      id: ThreadId.make("b"),
      pendingBackgroundTasks: [{ kind: "subagent" as const, taskId: "a", childThreadId: a.id }],
    };
    const shared = { ...a, id: ThreadId.make("shared") };
    const other = { ...v2ThreadShell, id: ThreadId.make("unrelated") };
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [a, b, shared, other],
    });
    const dispose = registry.mount(threads.threadShellsAtom);
    const before = registry.get(threads.threadShellsAtom);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [a, b, shared, { ...other, title: "Changed" }],
    });
    const after = registry.get(threads.threadShellsAtom);
    for (let i = 0; i < 3; i++) {
      expect(after[i]).toBe(before[i]);
      expect(after[i]!.pendingBackgroundTasks[0]?.state).toBe("unconfirmed");
      expect(resolveSessionStatus({ ...after[i]!, connectionConfirmed: true }).isSpinning).toBe(
        false,
      );
      expect(registry.get(threads.threadShellAtom({ environmentId, threadId: after[i]!.id }))).toBe(
        after[i],
      );
    }
    dispose();
    registry.dispose();
  });

  it("excludes Director workers from aggregates while preserving direct reads and user conversations", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const user = { ...v2ThreadShell, title: "Director planning" };
    const worker = { ...v2ThreadShell, id: ThreadId.make("director-worker:project:review") };
    const snapshot = { ...v2ShellSnapshot, threads: [user, worker] };
    registry.set(snapshotAtom(environmentId), snapshot);
    const projectShells = threads.threadShellsForProjectRefsAtom([
      { environmentId, projectId: user.projectId },
    ]);
    const atoms = [threads.threadShellsAtom, threads.navigationThreadShellsAtom, projectShells];
    const disposers = atoms.map((atom) => registry.mount(atom));
    const before = atoms.map((atom) => registry.get(atom));
    for (const shells of before) expect(shells.map((thread) => thread.id)).toEqual([user.id]);
    expect(registry.get(threads.threadRefsAtom).map((ref) => ref.threadId)).toEqual([
      user.id,
      worker.id,
    ]);
    expect(registry.get(threads.threadShellAtom({ environmentId, threadId: worker.id }))?.id).toBe(
      worker.id,
    );
    expect(registry.get(threads.environmentThreadsAtom(environmentId))).toEqual([user, worker]);
    registry.set(snapshotAtom(environmentId), {
      ...snapshot,
      threads: [user, { ...worker, title: "Worker progressed" }],
    });
    atoms.forEach((atom, index) => expect(registry.get(atom)).toBe(before[index]));
    expect(
      registry.get(threads.threadShellAtom({ environmentId, threadId: worker.id }))?.title,
    ).toBe("Worker progressed");
    disposers.forEach((dispose) => dispose());
    registry.dispose();
  });

  it("excludes disabled environments from navigationThreadShellsAtom and threadShellsAtom", () => {
    const { registry, threads, snapshotAtom, catalogValueAtom } = makeHarness([
      environmentId,
      remoteEnvironmentId,
    ]);
    const localThread = { ...v2ThreadShell, id: ThreadId.make("local-visible") };
    const disabledThread = { ...v2ThreadShell, id: ThreadId.make("disabled-hidden") };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [localThread] });
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [disabledThread],
    });
    const currentCatalog = registry.get(catalogValueAtom);
    const updatedEntries = new Map(currentCatalog.entries);
    const remoteEntry = updatedEntries.get(remoteEnvironmentId)!;
    updatedEntries.set(remoteEnvironmentId, { ...remoteEntry, enabled: false });
    registry.set(catalogValueAtom, { ...currentCatalog, entries: updatedEntries });

    expect(registry.get(threads.threadShellsAtom).map((thread) => thread.id)).toEqual([
      localThread.id,
    ]);
    expect(registry.get(threads.navigationThreadShellsAtom).map((thread) => thread.id)).toEqual([
      localThread.id,
    ]);
    registry.dispose();
  });

  it("preserves ordered reference arrays when a middle thread changes", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const snapshot = {
      ...v2ShellSnapshot,
      threads: ["a", "b", "c"].map((id) => ({ ...v2ThreadShell, id: ThreadId.make(id) })),
    };
    registry.set(snapshotAtom(environmentId), snapshot);
    const dispose = registry.mount(threads.threadRefsAtom);
    const before = registry.get(threads.threadRefsAtom);
    registry.set(
      snapshotAtom(environmentId),
      applyShellStreamEvent(snapshot, {
        kind: "thread.updated",
        location: "active",
        sequence: 1,
        thread: { ...snapshot.threads[1]!, title: "Updated" },
      }),
    );
    expect(registry.get(threads.threadRefsAtom)).toBe(before);
    dispose();
    registry.dispose();
  });

  it("keeps navigation stable on hidden subagent updates and retains user forks", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const child = {
      ...root,
      id: ThreadId.make("child"),
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const fork = {
      ...child,
      id: ThreadId.make("fork"),
      lineage: { ...child.lineage, relationshipToParent: "fork" as const },
    };
    const snapshot = { ...v2ShellSnapshot, threads: [root, child, fork] };
    registry.set(snapshotAtom(environmentId), snapshot);
    const dispose = registry.mount(threads.navigationThreadShellsAtom);
    const before = registry.get(threads.navigationThreadShellsAtom);
    expect(before.map((thread) => thread.id)).toEqual([root.id, fork.id]);
    registry.set(snapshotAtom(environmentId), {
      ...snapshot,
      threads: [root, { ...child, title: "Child streaming" }, fork],
    });
    expect(registry.get(threads.navigationThreadShellsAtom)).toBe(before);
    expect(registry.get(threads.threadShellsAtom)).toHaveLength(3);
    dispose();
    registry.dispose();
  });

  it("shares point and list values without retaining an atom for every listed thread", () => {
    const harness = makeHarness();
    const snapshot = {
      ...v2ShellSnapshot,
      threads: Array.from({ length: 200 }, (_, index) => ({
        ...v2ThreadShell,
        id: ThreadId.make(`thread-${index}`),
      })),
    };
    harness.registry.set(harness.snapshotAtom(environmentId), snapshot);
    const listAtom = harness.threads.threadShellsAtom;
    const projectListAtom = harness.threads.threadShellsForProjectRefsAtom([
      { environmentId, projectId: v2ThreadShell.projectId },
    ]);
    const disposeList = harness.registry.mount(listAtom);
    const disposeProjectList = harness.registry.mount(projectListAtom);
    try {
      const before = harness.registry.get(listAtom);
      expect(before).toHaveLength(200);
      expect(harness.registry.get(projectListAtom)).toEqual(before);
      expect(harness.registry.getNodes().size).toBeLessThan(20);
      const firstAtom = harness.threads.threadShellAtom({
        environmentId,
        threadId: snapshot.threads[0]!.id,
      });
      expect(harness.registry.get(firstAtom)).toBe(before[0]);

      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...snapshot,
        snapshotSequence: 1,
        threads: snapshot.threads.map((thread, index) =>
          index === 199 ? { ...thread, title: "Updated last thread" } : thread,
        ),
      });
      const after = harness.registry.get(listAtom);
      expect(after[0]).toBe(before[0]);
      expect(after.at(-1)).not.toBe(before.at(-1));
      expect(after.at(-1)?.title).toBe("Updated last thread");
      expect(harness.registry.get(projectListAtom).at(-1)).toBe(after.at(-1));
      expect(harness.registry.get(firstAtom)).toBe(after[0]);
      expect(harness.registry.getNodes().size).toBeLessThan(20);
    } finally {
      disposeProjectList();
      disposeList();
      harness.registry.dispose();
    }
  });

  it("preserves project memberships on updates and keeps the same thread separate per environment", () => {
    const harness = makeHarness([environmentId, remoteEnvironmentId]);
    const otherThread = {
      ...v2ThreadShell,
      id: ThreadId.make("other-thread"),
      projectId: otherProjectId,
    };
    const snapshot = { ...v2ShellSnapshot, threads: [v2ThreadShell, otherThread] };
    harness.registry.set(harness.snapshotAtom(environmentId), snapshot);
    const membershipAtom = harness.threads.environmentThreadRefsByProjectAtom(environmentId);
    const listAtom = harness.threads.threadShellsForProjectRefsAtom([
      { environmentId: remoteEnvironmentId, projectId: v2ThreadShell.projectId },
      { environmentId, projectId: v2ThreadShell.projectId },
    ]);
    const disposeList = harness.registry.mount(listAtom);
    try {
      const membership = harness.registry.get(membershipAtom);
      const before = harness.registry.get(listAtom);
      expect(before).toHaveLength(2);
      expect(before[0]).not.toBe(before[1]);
      expect(before.map((thread) => thread.environmentId)).toEqual([
        remoteEnvironmentId,
        environmentId,
      ]);

      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...snapshot,
        threads: [v2ThreadShell, { ...otherThread, title: "Changed elsewhere" }],
      });
      expect(harness.registry.get(membershipAtom)).toBe(membership);
      expect(harness.registry.get(listAtom)).toBe(before);

      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...snapshot,
        threads: [{ ...v2ThreadShell, projectId: otherProjectId }, otherThread],
      });
      expect(harness.registry.get(listAtom)).toEqual([before[0]]);
      harness.registry.set(harness.snapshotAtom(remoteEnvironmentId), {
        ...v2ShellSnapshot,
        threads: [],
      });
      expect(harness.registry.get(listAtom)).toEqual([]);
    } finally {
      disposeList();
      harness.registry.dispose();
    }
  });

  it("lights Needs your input only for a real question, and finds it however deep", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const ids = ["root", "helper", "nested", "leaf"].map((id) => ThreadId.make(id));
    // A finished chain: every run completed, nothing in any roster but the helpers themselves.
    const chain = (leafAsks: boolean) =>
      ids.map((id, index) => ({
        ...v2ThreadShell,
        id,
        status: "completed" as const,
        activityRunStatus: null,
        lineage: {
          rootThreadId: ids[0]!,
          parentThreadId: index === 0 ? null : ids[index - 1]!,
          relationshipToParent: index === 0 ? null : ("subagent" as const),
        },
        pendingRuntimeRequest:
          leafAsks && index === ids.length - 1
            ? {
                id: RuntimeRequestId.make("question"),
                kind: "user_input" as const,
                executionBlocked: false,
                createdAt: v2ThreadShell.updatedAt,
              }
            : null,
      }));
    const statuses = () =>
      ids.map((threadId) =>
        resolveSessionStatus({
          ...registry.get(threads.threadShellAtom({ environmentId, threadId }))!,
          connectionConfirmed: true,
        }),
      );

    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: chain(true) });
    expect(statuses().map((status) => status.needsInput)).toEqual([true, true, true, true]);
    expect(statuses().map((status) => status.isSpinning)).toEqual([false, false, false, false]);
    const shells = registry.get(threads.threadShellsAtom);
    expect(findQuestionThread(shells, ids[0]!)?.id).toBe(ids[3]);
    expect(findQuestionThread(shells, ids[2]!)?.id).toBe(ids[3]);

    // The helper's question closed when its turn ended: nothing above it waits on the user.
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: chain(false) });
    expect(statuses().map((status) => status.needsInput)).toEqual([false, false, false, false]);
    expect(statuses().map((status) => status.kind)).toEqual(["idle", "idle", "idle", "idle"]);
    expect(findQuestionThread(registry.get(threads.threadShellsAtom), ids[0]!)).toBeNull();
  });
});
