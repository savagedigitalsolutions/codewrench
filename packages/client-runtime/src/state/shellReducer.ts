import {
  isDirectorPlannerThread,
  isDirectorWorkerThread,
  type OrchestrationProjectShell,
  type OrchestrationV2RemovedSettledShellSummary,
  type OrchestrationV2SettledCountsByProject,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  type ProjectId,
} from "@t3tools/contracts";
import { isAutomationThread } from "@t3tools/shared/threadOrigin";

function omitSettledCountsProject(
  countsByProject: OrchestrationV2SettledCountsByProject | undefined,
  projectId: ProjectId,
): OrchestrationV2SettledCountsByProject | undefined {
  if (countsByProject === undefined || !(projectId in countsByProject)) {
    return countsByProject;
  }
  const next: Record<ProjectId, { total: number; automation: number }> = { ...countsByProject };
  delete next[projectId];
  return next;
}

function decrementProjectSettledCount(
  countsByProject: OrchestrationV2SettledCountsByProject | undefined,
  projectId: ProjectId,
  isAutomation: boolean,
): OrchestrationV2SettledCountsByProject | undefined {
  if (countsByProject === undefined) {
    return undefined;
  }
  const existing = countsByProject[projectId];
  if (existing === undefined || existing.total <= 0) {
    return countsByProject;
  }
  const nextTotal = existing.total - 1;
  const nextAutomation = Math.min(
    nextTotal,
    Math.max(0, existing.automation - (isAutomation ? 1 : 0)),
  );
  const next: Record<ProjectId, { total: number; automation: number }> = { ...countsByProject };
  if (nextTotal <= 0) {
    delete next[projectId];
  } else {
    next[projectId] = { total: nextTotal, automation: nextAutomation };
  }
  return next;
}

function decrementOmittedSettledCountsForIncomingThread(
  snapshot: OrchestrationV2ShellSnapshot,
  thread: OrchestrationV2ThreadShell,
  options?: { readonly enteredActive?: boolean },
): OrchestrationV2SettledCountsByProject | undefined {
  const countsByProject = snapshot.settledCountsByProject;
  if (countsByProject === undefined || options?.enteredActive === true) {
    return countsByProject;
  }
  if (
    snapshot.threads.some((existing) => existing.id === thread.id) ||
    snapshot.archivedThreads.some((existing) => existing.id === thread.id)
  ) {
    return countsByProject;
  }
  if (
    thread.deletedAt !== null ||
    thread.lineage.relationshipToParent === "subagent" ||
    isDirectorWorkerThread(thread.id) ||
    isDirectorPlannerThread(thread.id)
  ) {
    return countsByProject;
  }
  const wasPreviouslySettled =
    thread.settledAt !== null ||
    thread.settledOverride !== null ||
    (thread.unsettledAt ?? null) !== null;
  if (!wasPreviouslySettled) {
    return countsByProject;
  }
  const isAutomation = isAutomationThread({
    id: thread.id,
    origin: thread.origin,
    createdBy: thread.createdBy,
    creationSource: thread.creationSource,
    lineage: thread.lineage,
  });
  return decrementProjectSettledCount(countsByProject, thread.projectId, isAutomation);
}

function decrementOmittedSettledCountsForRemovedThread(
  snapshot: OrchestrationV2ShellSnapshot,
  threadId: OrchestrationV2ThreadShell["id"],
  location: "active" | "archive",
  removedSettled: OrchestrationV2RemovedSettledShellSummary | undefined,
): OrchestrationV2SettledCountsByProject | undefined {
  const countsByProject = snapshot.settledCountsByProject;
  if (countsByProject === undefined || location !== "active" || removedSettled === undefined) {
    return countsByProject;
  }
  if (
    snapshot.threads.some((existing) => existing.id === threadId) ||
    snapshot.archivedThreads.some((existing) => existing.id === threadId)
  ) {
    return countsByProject;
  }
  return decrementProjectSettledCount(
    countsByProject,
    removedSettled.projectId,
    removedSettled.isAutomation,
  );
}

function replaceAt<T>(items: ReadonlyArray<T>, index: number, item: T): ReadonlyArray<T> {
  if (items[index] === item) return items;
  const next = items.slice();
  next[index] = item;
  return next;
}

function upsertById<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  item: T,
): ReadonlyArray<T> {
  const index = items.findIndex((candidate) => candidate.id === item.id);
  if (index === -1) return [...items, item];
  return replaceAt(items, index, item);
}

function removeById<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  id: unknown,
): ReadonlyArray<T> {
  const index = items.findIndex((candidate) => candidate.id === id);
  if (index === -1) return items;
  if (items.length === 1) return [];
  const next = items.slice();
  next.splice(index, 1);
  return next;
}

function retainRepositoryIdentity(
  previous: OrchestrationProjectShell | undefined,
  next: OrchestrationProjectShell,
): OrchestrationProjectShell {
  if (
    next.repositoryIdentity == null &&
    previous?.repositoryIdentity != null &&
    previous.workspaceRoot === next.workspaceRoot
  ) {
    return { ...next, repositoryIdentity: previous.repositoryIdentity };
  }
  return next;
}

export interface MergeShellSnapshotOptions {
  /**
   * Metadata-only enrichment refresh: structure and sequence never change;
   * listed roots accept identity exactly (including null).
   * Omit this options object for authoritative HTTP/initial WebSocket snapshots.
   */
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}

/**
 * Merge an incoming full shell snapshot into prior client state.
 *
 * Authoritative snapshots (no options) replace structure and sequence even when
 * lower than cache, while retaining a prior non-null identity when the candidate
 * is still unresolved/null for the same root.
 *
 * Enrichment snapshots (options present) only patch repository identity for
 * matching current projects. They never replace projects, threads, archives,
 * or sequence, regardless of the incoming snapshot sequence.
 */
export function mergeShellSnapshotProjects(
  previous: OrchestrationV2ShellSnapshot | null | undefined,
  next: OrchestrationV2ShellSnapshot,
  options?: MergeShellSnapshotOptions,
): OrchestrationV2ShellSnapshot {
  if (previous === null || previous === undefined) {
    return next;
  }

  const isEnrichment = options !== undefined;
  const resolvedRootSet = isEnrichment ? new Set(options.resolvedRepositoryIdentityRoots) : null;

  if (isEnrichment) {
    const nextById = new Map(next.projects.map((project) => [project.id, project] as const));
    let changed = false;
    const mergedProjects = previous.projects.map((project) => {
      const candidate = nextById.get(project.id);
      if (candidate === undefined || candidate.workspaceRoot !== project.workspaceRoot) {
        return project;
      }
      if (resolvedRootSet?.has(project.workspaceRoot) === true) {
        if (project.repositoryIdentity === candidate.repositoryIdentity) {
          return project;
        }
        changed = true;
        return { ...project, repositoryIdentity: candidate.repositoryIdentity };
      }
      if (project.repositoryIdentity == null && candidate.repositoryIdentity != null) {
        changed = true;
        return { ...project, repositoryIdentity: candidate.repositoryIdentity };
      }
      return project;
    });
    return changed ? { ...previous, projects: mergedProjects } : previous;
  }

  const previousById = new Map(previous.projects.map((project) => [project.id, project] as const));
  return {
    ...next,
    projects: next.projects.map((project) => {
      const prior = previousById.get(project.id);
      if (resolvedRootSet?.has(project.workspaceRoot) === true) {
        return project;
      }
      return retainRepositoryIdentity(prior, project);
    }),
  };
}

/** Applies one committed V2 shell delta while preserving active/archive exclusivity. */
export function applyShellStreamEvent(
  snapshot: OrchestrationV2ShellSnapshot,
  event: Exclude<
    OrchestrationV2ShellStreamItem,
    { readonly kind: "snapshot" } | { readonly kind: "synchronized" }
  >,
): OrchestrationV2ShellSnapshot {
  if (event.sequence <= snapshot.snapshotSequence) return snapshot;

  switch (event.kind) {
    case "project.updated": {
      // Enrichment is async. A project mutation can land with null
      // repositoryIdentity while an earlier snapshot already resolved it.
      // Keep the prior identity for the same workspace root so multi-env
      // grouping does not split until a full snapshot refresh arrives.
      const index = snapshot.projects.findIndex((project) => project.id === event.project.id);
      const previous = index === -1 ? undefined : snapshot.projects[index];
      const project = retainRepositoryIdentity(previous, event.project);
      return {
        ...snapshot,
        projects:
          index === -1
            ? [...snapshot.projects, project]
            : replaceAt(snapshot.projects, index, project),
        snapshotSequence: event.sequence,
      };
    }
    case "project.removed": {
      const nextCounts = omitSettledCountsProject(snapshot.settledCountsByProject, event.projectId);
      return {
        ...snapshot,
        projects: removeById(snapshot.projects, event.projectId),
        ...(nextCounts !== undefined ? { settledCountsByProject: nextCounts } : {}),
        snapshotSequence: event.sequence,
      };
    }
    case "thread.updated": {
      const nextCounts = decrementOmittedSettledCountsForIncomingThread(snapshot, event.thread, {
        ...(event.enteredActive !== undefined ? { enteredActive: event.enteredActive } : {}),
      });
      return {
        ...snapshot,
        threads:
          event.location === "active"
            ? upsertById(snapshot.threads, event.thread)
            : removeById(snapshot.threads, event.thread.id),
        // The archive has its own bounded query/subscription. Older servers may
        // still send archive-located deltas here; remove them from the normal
        // shell instead of growing its persisted cache again.
        archivedThreads: removeById(snapshot.archivedThreads, event.thread.id),
        ...(nextCounts !== undefined ? { settledCountsByProject: nextCounts } : {}),
        snapshotSequence: event.sequence,
      };
    }
    case "thread.removed": {
      const nextCounts = decrementOmittedSettledCountsForRemovedThread(
        snapshot,
        event.threadId,
        event.location,
        event.removedSettled,
      );
      return {
        ...snapshot,
        threads: removeById(snapshot.threads, event.threadId),
        archivedThreads: removeById(snapshot.archivedThreads, event.threadId),
        ...(nextCounts !== undefined ? { settledCountsByProject: nextCounts } : {}),
        snapshotSequence: event.sequence,
      };
    }
    default:
      return snapshot;
  }
}
