import {
  isDirectorPlannerThread,
  isDirectorWorkerThread,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts";
import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";

import type { EnvironmentThreadShell } from "./models.ts";
import { resolveSessionHelperStatus } from "./sessionStatus.ts";
import { presentThreadShell } from "./models.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import {
  arrayElementsEqual,
  parseProjectRefCollectionKey,
  parseThreadKey,
  projectRefCollectionKey,
  threadKey,
  threadRefsEqual,
} from "./entities.ts";

const EMPTY_THREADS: ReadonlyArray<OrchestrationV2ThreadShell> = Object.freeze([]);
const EMPTY_SCOPED_THREAD_REFS: ReadonlyArray<ScopedThreadRef> = Object.freeze([]);
const EMPTY_THREAD_INDEX: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> = new Map();
const EMPTY_THREAD_REFS_BY_PROJECT: ReadonlyMap<
  ProjectId,
  ReadonlyArray<ScopedThreadRef>
> = new Map();

export function createEnvironmentThreadShellAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
}) {
  // Director workers stay in the source index for direct links and retained history,
  // but never participate in ordinary conversation lists or project activity.
  // Point reads and aggregate lists share values without keeping an atom alive
  // for every listed thread. Replaced source objects can be collected.
  const scopedThreads = new WeakMap<
    OrchestrationV2ThreadShell,
    Map<EnvironmentId, EnvironmentThreadShell>
  >();
  const baseScopedThread = (environmentId: EnvironmentId, thread: OrchestrationV2ThreadShell) => {
    let byEnvironment = scopedThreads.get(thread);
    if (byEnvironment === undefined) {
      byEnvironment = new Map();
      scopedThreads.set(thread, byEnvironment);
    }
    let value = byEnvironment.get(environmentId);
    if (value === undefined) {
      value = presentThreadShell(environmentId, thread);
      byEnvironment.set(environmentId, value);
    }
    return value;
  };

  const environmentThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlyArray<OrchestrationV2ThreadShell> =>
        get(input.snapshotAtom(environmentId))?.threads ?? EMPTY_THREADS,
    ).pipe(Atom.withLabel(`environment-threads:${environmentId}`)),
  );

  const environmentThreadIndexAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (threads.length === 0) {
        return EMPTY_THREAD_INDEX;
      }
      const index = new Map<ThreadId, OrchestrationV2ThreadShell>();
      for (const thread of threads) index.set(thread.id, thread);
      return index;
    }).pipe(Atom.withLabel(`environment-thread-index:${environmentId}`)),
  );

  const resolvedThreads = new WeakMap<EnvironmentThreadShell, EnvironmentThreadShell>();
  // One graph pass per snapshot, shared by list and point reads. Only a changed roster/state
  // replaces a parent shell. Lineage keeps resumed children visible after delegation settles.
  const resolvedThreadIndexAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const index = get(environmentThreadIndexAtom(environmentId));
      const children = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
      for (const child of index.values()) {
        const parentId = child.lineage.parentThreadId;
        if (parentId === null || child.lineage.relationshipToParent !== "subagent") continue;
        const siblings = children.get(parentId) ?? [];
        siblings.push(child);
        children.set(parentId, siblings);
      }
      const resolved = new Map<ThreadId, EnvironmentThreadShell>();
      const visiting = new Set<ThreadId>();
      const visit = (thread: OrchestrationV2ThreadShell): EnvironmentThreadShell => {
        const cached = resolved.get(thread.id);
        if (cached) return cached;
        const base = baseScopedThread(environmentId, thread);
        // Most rows have no helpers. Reuse the scoped shell without allocating a
        // roster, sets and filtered copies for every unrelated streaming update.
        if (base.pendingBackgroundTasks.length === 0 && !children.has(thread.id)) {
          resolved.set(thread.id, base);
          return base;
        }
        visiting.add(thread.id);
        const roster = [...base.pendingBackgroundTasks];
        const synthetic = new Set<string>();
        const named = new Set(
          roster.flatMap((task) =>
            task.kind === "subagent" && task.childThreadId ? [task.childThreadId] : [],
          ),
        );
        for (const child of children.get(thread.id) ?? []) {
          if (!named.has(child.id)) {
            const taskId = `thread:${child.id}`;
            synthetic.add(taskId);
            roster.push({
              kind: "subagent",
              taskId,
              childThreadId: child.id,
              description: child.title,
            });
          }
        }
        const tasks = roster
          .map((task) => {
            if (task.kind !== "subagent" || task.childThreadId === undefined) return task;
            const child = index.get(task.childThreadId);
            if (!child) return task;
            const helper = visiting.has(child.id)
              ? { state: "unconfirmed" as const, needsInput: false, updatedAt: undefined }
              : resolveSessionHelperStatus(visit(child), true);
            // A provider-native subagent's thread never gets runs, so it always looks idle; the
            // provider's own roster entry says whether it still works. A synthetic entry has no
            // such word, so it stays dropped.
            if (
              helper.state === null &&
              !synthetic.has(task.taskId) &&
              isProviderNativeSubagentThread(child)
            ) {
              return task;
            }
            // Carry the child's last activity: the shell graph has no clock, so only a caller
            // holding one can tell a quiet helper from a working one.
            return {
              ...task,
              state: helper.state,
              needsInput: helper.needsInput,
              ...(helper.updatedAt === undefined ? {} : { updatedAt: helper.updatedAt }),
            };
          })
          .filter((task) => !synthetic.has(task.taskId) || task.state !== null);
        visiting.delete(thread.id);
        const previous = resolvedThreads.get(base);
        const same =
          previous &&
          tasks.length === previous.pendingBackgroundTasks.length &&
          tasks.every((task, i) => {
            const old = previous.pendingBackgroundTasks[i];
            return (
              old &&
              task.taskId === old.taskId &&
              task.state === old.state &&
              task.needsInput === old.needsInput &&
              task.updatedAt === old.updatedAt &&
              task.description === old.description
            );
          });
        const result =
          tasks.length === 0 ? base : same ? previous : { ...base, pendingBackgroundTasks: tasks };
        resolvedThreads.set(base, result);
        resolved.set(thread.id, result);
        return result;
      };
      // A recursive visit can resolve a child first. Preserve server order for lists.
      const ordered = new Map<ThreadId, EnvironmentThreadShell>();
      for (const thread of index.values()) ordered.set(thread.id, visit(thread));
      return ordered;
    }),
  );

  const environmentThreadRefsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyArray<ScopedThreadRef> = [];
    return Atom.make((get) => {
      const next = get(environmentThreadsAtom(environmentId)).map((thread) => ({
        environmentId,
        threadId: thread.id,
      }));
      if (threadRefsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-thread-refs:${environmentId}`));
  });

  const environmentThreadRefsByProjectAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<
      ProjectId,
      ReadonlyArray<ScopedThreadRef>
    > = EMPTY_THREAD_REFS_BY_PROJECT;
    return Atom.make((get) => {
      const grouped = new Map<ProjectId, ScopedThreadRef[]>();
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        if (isDirectorWorkerThread(thread.id) || isDirectorPlannerThread(thread.id)) continue;
        const refs = grouped.get(thread.projectId);
        const ref = { environmentId, threadId: thread.id };
        if (refs === undefined) {
          grouped.set(thread.projectId, [ref]);
        } else {
          refs.push(ref);
        }
      }
      if (grouped.size === 0) {
        previous = EMPTY_THREAD_REFS_BY_PROJECT;
        return previous;
      }
      const next = new Map<ProjectId, ReadonlyArray<ScopedThreadRef>>();
      for (const [projectId, refs] of grouped) {
        const previousRefs = previous.get(projectId);
        next.set(
          projectId,
          previousRefs !== undefined && threadRefsEqual(previousRefs, refs) ? previousRefs : refs,
        );
      }
      const previousProjectIds = [...previous.keys()];
      if (
        next.size === previous.size &&
        [...next].every(
          ([projectId, refs], index) =>
            previousProjectIds[index] === projectId && previous.get(projectId) === refs,
        )
      ) {
        return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-refs-by-project:${environmentId}`));
  });

  const threadShellAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const index = get(resolvedThreadIndexAtom(ref.environmentId));
      const source = index.get(ref.threadId) ?? null;
      return source;
    }).pipe(Atom.withLabel(`environment-thread-shell:${key}`));
  });

  const threadShellsForProjectRefsAtomFamily = Atom.family((key: string) => {
    const projectRefs = parseProjectRefCollectionKey(key);
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      const next: EnvironmentThreadShell[] = [];
      const seen = new Set<string>();
      for (const projectRef of projectRefs) {
        const refs =
          get(environmentThreadRefsByProjectAtom(projectRef.environmentId)).get(
            projectRef.projectId,
          ) ?? EMPTY_SCOPED_THREAD_REFS;
        if (refs.length === 0) continue;
        const threads = get(resolvedThreadIndexAtom(projectRef.environmentId));
        for (const ref of refs) {
          const key = threadKey(ref);
          if (seen.has(key)) {
            continue;
          }
          seen.add(key);
          const thread = threads.get(ref.threadId);
          if (thread !== undefined) {
            next.push(thread);
          }
        }
      }
      if (arrayElementsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-shells-for-projects:${key}`));
  });

  let previousThreadRefs: ReadonlyArray<ScopedThreadRef> = [];
  const threadRefsAtom = Atom.make((get) => {
    const refs: ScopedThreadRef[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      refs.push(...get(environmentThreadRefsAtom(environmentId)));
    }
    if (threadRefsEqual(previousThreadRefs, refs)) {
      return previousThreadRefs;
    }
    previousThreadRefs = refs;
    return refs;
  }).pipe(Atom.withLabel("environment-thread-refs"));

  let previousThreadShells: ReadonlyArray<EnvironmentThreadShell> = [];
  const threadShellsAtom = Atom.make((get) => {
    const next: EnvironmentThreadShell[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      for (const thread of get(resolvedThreadIndexAtom(environmentId)).values()) {
        if (isDirectorWorkerThread(thread.id) || isDirectorPlannerThread(thread.id)) continue;
        next.push(thread);
      }
    }
    if (arrayElementsEqual(previousThreadShells, next)) {
      return previousThreadShells;
    }
    previousThreadShells = next;
    return previousThreadShells;
  }).pipe(Atom.withLabel("environment-thread-shell-list"));

  let previousNavigationShells: ReadonlyArray<EnvironmentThreadShell> = [];
  const navigationThreadShellsAtom = Atom.make((get) => {
    const next: EnvironmentThreadShell[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      for (const thread of get(resolvedThreadIndexAtom(environmentId)).values()) {
        if (isDirectorWorkerThread(thread.id) || isDirectorPlannerThread(thread.id)) continue;
        if (thread.archivedAt !== null || thread.lineage.relationshipToParent === "subagent")
          continue;
        next.push(thread);
      }
    }
    if (arrayElementsEqual(previousNavigationShells, next)) return previousNavigationShells;
    previousNavigationShells = next;
    return next;
  }).pipe(Atom.withLabel("environment-navigation-thread-shells"));

  return {
    environmentThreadsAtom,
    environmentThreadIndexAtom,
    environmentThreadRefsAtom,
    environmentThreadRefsByProjectAtom,
    threadRefsAtom,
    threadShellsAtom,
    navigationThreadShellsAtom,
    threadShellsForProjectRefsAtom: (refs: ReadonlyArray<ScopedProjectRef>) =>
      threadShellsForProjectRefsAtomFamily(projectRefCollectionKey(refs)),
    threadShellAtom: (ref: ScopedThreadRef) => threadShellAtomFamily(threadKey(ref)),
  };
}
