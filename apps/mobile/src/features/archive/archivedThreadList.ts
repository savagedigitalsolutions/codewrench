import type { ArchivedSnapshotEntry } from "@t3tools/client-runtime/state/threads";
import {
  scopeProject,
  scopeThreadShell,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { scoreTextSearchMatch, tokenizeSearchQuery } from "@t3tools/shared/searchQuery";
import { threadPullRequestSearchTerms } from "@t3tools/shared/threadPullRequests";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";

import { scopedProjectKey } from "../../lib/scopedEntities";

export type ArchivedThreadSortOrder = "newest" | "oldest";

export interface ArchivedThreadGroup {
  readonly key: string;
  readonly project: EnvironmentProject;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
}

function archiveTimestamp(thread: EnvironmentThreadShell): number {
  const timestamp = Date.parse(thread.archivedAt ?? thread.updatedAt);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

export function buildArchivedThreadGroups(input: {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly environmentLabels: Readonly<Record<string, string>>;
  readonly environmentId: EnvironmentId | null;
  readonly searchQuery: string;
  readonly sortOrder: ArchivedThreadSortOrder;
}): ReadonlyArray<ArchivedThreadGroup> {
  const hasSearchQuery = tokenizeSearchQuery(input.searchQuery).length > 0;
  const groups: Array<{
    readonly group: ArchivedThreadGroup;
    readonly bestScore: number;
  }> = [];

  for (const entry of input.snapshots) {
    if (input.environmentId !== null && input.environmentId !== entry.environmentId) {
      continue;
    }

    const environmentLabel = input.environmentLabels[entry.environmentId] ?? null;
    const threadsByProjectId = new Map<string, EnvironmentThreadShell[]>();
    for (const thread of entry.snapshot.threads) {
      if (thread.archivedAt === null) {
        continue;
      }
      const threads = threadsByProjectId.get(thread.projectId) ?? [];
      threads.push(scopeThreadShell(entry.environmentId, thread));
      threadsByProjectId.set(thread.projectId, threads);
    }

    for (const rawProject of entry.snapshot.projects) {
      const project = scopeProject(entry.environmentId, rawProject);
      const projectThreads = threadsByProjectId.get(project.id) ?? [];
      const scoredThreads: Array<{
        readonly thread: EnvironmentThreadShell;
        readonly score: number;
      }> = [];

      for (const thread of projectThreads) {
        if (!hasSearchQuery) {
          scoredThreads.push({ thread, score: 0 });
          continue;
        }
        const score = scoreTextSearchMatch({
          primaryFields: [thread.title],
          secondaryFields: [
            thread.branch,
            ...threadPullRequestSearchTerms(thread),
            project.title,
            project.workspaceRoot,
            environmentLabel,
          ],
          query: input.searchQuery,
        });
        if (score !== null) {
          scoredThreads.push({ thread, score });
        }
      }

      if (scoredThreads.length === 0) {
        continue;
      }

      const timestampOrder = input.sortOrder === "newest" ? Order.flip(Order.Number) : Order.Number;
      const sortedThreads = Arr.sort(
        scoredThreads,
        Order.mapInput(
          Order.Struct({
            score: Order.flip(Order.Number),
            timestamp: timestampOrder,
            title: Order.String,
            id: Order.String,
          }),
          (entryItem: { readonly thread: EnvironmentThreadShell; readonly score: number }) => ({
            score: entryItem.score,
            timestamp: archiveTimestamp(entryItem.thread),
            title: entryItem.thread.title,
            id: entryItem.thread.id,
          }),
        ),
      );
      groups.push({
        bestScore: sortedThreads[0]?.score ?? 0,
        group: {
          key: scopedProjectKey(project.environmentId, project.id),
          project,
          threads: sortedThreads.map((entryItem) => entryItem.thread),
        },
      });
    }
  }

  const timestampOrder = input.sortOrder === "newest" ? Order.flip(Order.Number) : Order.Number;
  return Arr.sort(
    groups,
    Order.mapInput(
      Order.Struct({
        score: Order.flip(Order.Number),
        timestamp: timestampOrder,
        title: Order.String,
        key: Order.String,
      }),
      (entryItem: { readonly group: ArchivedThreadGroup; readonly bestScore: number }) => ({
        score: entryItem.bestScore,
        timestamp: entryItem.group.threads[0] ? archiveTimestamp(entryItem.group.threads[0]) : 0,
        title: entryItem.group.project.title,
        key: entryItem.group.key,
      }),
    ),
  ).map((entryItem) => entryItem.group);
}
