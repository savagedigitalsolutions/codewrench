import type {
  ApplicationStoredEvent,
  OrchestrationProjectShell,
  OrchestrationV2AppThread,
  OrchestrationV2ArchivedShellStreamItem,
  OrchestrationV2RemovedSettledShellSummary,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
} from "@t3tools/contracts";
import { OrchestrationProjectShell as ProjectShellSchema } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { classifyOmittedSettledAppThread, classifyOmittedSettledShell } from "./ProjectionStore.ts";

/** Build the regular navigation shell without duplicating the archive dataset. */
export function buildActiveShellSnapshot(input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads: OrchestrationV2ThreadShellSnapshot;
  readonly snapshotSequence: number;
}): OrchestrationV2ShellSnapshot {
  return {
    schemaVersion: input.threads.schemaVersion,
    snapshotSequence: input.snapshotSequence,
    projects: input.projects,
    threads: input.threads.threads,
    archivedThreads: [],
    ...(input.threads.settledCountsByProject !== undefined
      ? { settledCountsByProject: input.threads.settledCountsByProject }
      : {}),
  };
}

export type ShellThreadInitialMembership = "active" | "outside" | "unknown";

export type ShellApplicationThreadEvent = {
  readonly threadId: OrchestrationV2StoredEvent["event"]["threadId"];
  readonly type?: OrchestrationV2StoredEvent["event"]["type"];
  readonly payload?: unknown;
  readonly initialMembership?: ShellThreadInitialMembership;
  readonly removedSettled?: OrchestrationV2RemovedSettledShellSummary;
  readonly preUnsettleSettled?: OrchestrationV2RemovedSettledShellSummary;
};

export type ShellApplicationEvent =
  | Pick<
      Extract<ApplicationStoredEvent, { readonly aggregateKind: "project" }>,
      "aggregateKind" | "aggregateId" | "type" | "sequence"
    >
  | {
      readonly sequence: number;
      readonly event: ShellApplicationThreadEvent;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function resolveThreadInitialMembership(
  event: ShellApplicationThreadEvent,
): ShellThreadInitialMembership {
  if (event.initialMembership !== undefined) {
    return event.initialMembership;
  }
  if (event.type === "thread.created" || event.type === "thread.unarchived") {
    return "outside";
  }
  if (event.type === "thread.archived") {
    return "active";
  }
  if (
    typeof event.type === "string" &&
    event.type.startsWith("thread.") &&
    isRecord(event.payload) &&
    "archivedAt" in event.payload
  ) {
    return event.payload.archivedAt == null ? "active" : "outside";
  }
  return "unknown";
}

function resolveDeletedSettledSummary(
  event: ShellApplicationThreadEvent,
): OrchestrationV2RemovedSettledShellSummary | undefined {
  if (event.removedSettled !== undefined) {
    return event.removedSettled;
  }
  if (event.type !== "thread.deleted" || !isRecord(event.payload)) {
    return undefined;
  }
  if (event.payload.projectId == null) {
    return undefined;
  }
  return (
    classifyOmittedSettledAppThread(
      { id: event.threadId, ...event.payload } as unknown as OrchestrationV2AppThread,
      { ignoreDeletedAt: true },
    ) ?? undefined
  );
}

function resolvePreUnsettleSettledSummary(
  event: ShellApplicationThreadEvent,
): OrchestrationV2RemovedSettledShellSummary | undefined {
  if (event.preUnsettleSettled !== undefined) {
    return event.preUnsettleSettled;
  }
  if (event.type !== "thread.unsettled" || !isRecord(event.payload)) {
    return undefined;
  }
  if (event.payload.projectId == null || event.payload.archivedAt != null) {
    return undefined;
  }
  return (
    classifyOmittedSettledAppThread(
      {
        id: event.threadId,
        ...event.payload,
        settledOverride: "settled",
      } as unknown as OrchestrationV2AppThread,
      { ignoreDeletedAt: true },
    ) ?? undefined
  );
}

/** Shell updates refetch an aggregate; drop transcript bodies before retaining an event. */
export function toShellApplicationEvent(stored: ApplicationStoredEvent): ShellApplicationEvent {
  if ("aggregateKind" in stored) {
    return {
      aggregateKind: stored.aggregateKind,
      aggregateId: stored.aggregateId,
      type: stored.type,
      sequence: stored.sequence,
    };
  }
  const initialMembership = resolveThreadInitialMembership(stored.event);
  const removedSettled = resolveDeletedSettledSummary(stored.event);
  const preUnsettleSettled = resolvePreUnsettleSettledSummary(stored.event);
  return {
    sequence: stored.sequence,
    event: {
      threadId: stored.event.threadId,
      ...(initialMembership !== "unknown" ? { initialMembership } : {}),
      ...(removedSettled !== undefined ? { removedSettled } : {}),
      ...(preUnsettleSettled !== undefined ? { preUnsettleSettled } : {}),
    },
  };
}

/** Keep only the newest shell-relevant event per project/thread aggregate. */
export function coalesceShellApplicationEvents<A extends ShellApplicationEvent>(
  events: ReadonlyArray<A>,
): ReadonlyArray<A> {
  const latestByAggregate = new Map<string, A>();
  for (const stored of events) {
    if ("aggregateKind" in stored) {
      latestByAggregate.set(`project:${stored.aggregateId}`, stored);
      continue;
    }
    const key = `thread:${stored.event.threadId}`;
    const prior = latestByAggregate.get(key);
    if (prior === undefined || "aggregateKind" in prior) {
      latestByAggregate.set(key, stored);
      continue;
    }
    const priorMembership = resolveThreadInitialMembership(prior.event);
    const nextMembership = resolveThreadInitialMembership(stored.event);
    const mergedMembership = priorMembership !== "unknown" ? priorMembership : nextMembership;
    const priorPreUnsettle = resolvePreUnsettleSettledSummary(prior.event);
    const nextPreUnsettle = resolvePreUnsettleSettledSummary(stored.event);
    const mergedPreUnsettle =
      priorPreUnsettle ?? (priorMembership !== "outside" ? nextPreUnsettle : undefined);
    const nextDeletedSettled = resolveDeletedSettledSummary(stored.event);
    const mergedRemovedSettled =
      stored.event.type === "thread.deleted" || stored.event.removedSettled !== undefined
        ? (nextDeletedSettled ?? mergedPreUnsettle)
        : undefined;
    if (
      mergedMembership === nextMembership &&
      mergedPreUnsettle === stored.event.preUnsettleSettled &&
      mergedRemovedSettled === stored.event.removedSettled
    ) {
      latestByAggregate.set(key, stored);
      continue;
    }
    latestByAggregate.set(key, {
      ...stored,
      event: {
        ...stored.event,
        ...(mergedMembership !== "unknown" ? { initialMembership: mergedMembership } : {}),
        ...(mergedPreUnsettle !== undefined ? { preUnsettleSettled: mergedPreUnsettle } : {}),
        ...(mergedRemovedSettled !== undefined ? { removedSettled: mergedRemovedSettled } : {}),
      },
    });
  }
  return Array.from(latestByAggregate.values()).sort(
    (left, right) => left.sequence - right.sequence,
  );
}

/**
 * Emit the initial shell prefix strictly first, then merge the post-prefix
 * tail with enrichment refreshes. Prevents a newer marked enrichment from
 * landing before the unmarked authoritative initial snapshot.
 */
export function composeShellStreamWithEnrichment<A, E, R, A2, E2, R2, A3, E3, R3>(input: {
  readonly initial: Stream.Stream<A, E, R>;
  readonly tail: Stream.Stream<A2, E2, R2>;
  readonly enrichment: Stream.Stream<A3, E3, R3>;
}): Stream.Stream<A | A2 | A3, E | E2 | E3, R | R2 | R3> {
  return Stream.concat(input.initial, Stream.merge(input.tail, input.enrichment));
}

const sameProjects = Schema.toEquivalence(Schema.Array(ProjectShellSchema));

/** Drop repeated metadata refreshes within one subscription, preserving resolution progress. */
export function dedupeShellEnrichment<E, R>(
  stream: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>,
): Stream.Stream<OrchestrationV2ShellStreamItem, E, R> {
  return Stream.suspend(() => {
    let previous:
      | {
          readonly projects: ReadonlyArray<OrchestrationProjectShell>;
          readonly roots: ReadonlySet<string>;
        }
      | undefined;
    return stream.pipe(
      Stream.filter((item) => {
        if (item.kind !== "snapshot") {
          // A project delta may change which projects/identities a later refresh repairs.
          if (item.kind === "project.updated" || item.kind === "project.removed")
            previous = undefined;
          return true;
        }
        if (
          item.resolvedRepositoryIdentityRoots === undefined ||
          item.snapshot.threads.length > 0 ||
          item.snapshot.archivedThreads.length > 0
        ) {
          previous = undefined;
          return true;
        }
        const roots = new Set(item.resolvedRepositoryIdentityRoots);
        const prior = previous;
        if (
          prior !== undefined &&
          roots.size === prior.roots.size &&
          [...roots].every((root) => prior.roots.has(root)) &&
          sameProjects(prior.projects, item.snapshot.projects)
        )
          return false;
        previous = { projects: item.snapshot.projects, roots };
        return true;
      }),
    );
  });
}

/** Build a shell snapshot stream item for a batched enrichment completion. */
export function shellStreamItemFromEnrichmentRefresh(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly changes: ReadonlyArray<{ readonly workspaceRoot: string }>;
}): Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }> {
  const resolvedRepositoryIdentityRoots = [
    ...new Set(input.changes.map((change) => change.workspaceRoot)),
  ];
  return {
    kind: "snapshot",
    snapshot: {
      ...input.snapshot,
      projects: input.snapshot.projects.filter((project) =>
        resolvedRepositoryIdentityRoots.includes(project.workspaceRoot),
      ),
      threads: [],
      archivedThreads: [],
    },
    resolvedRepositoryIdentityRoots,
  };
}

/**
 * Initial subscribe frames: always emit the unmarked authoritative snapshot,
 * then a same-sequence enrichment frame only when some roots already resolved.
 */
export function shellStreamItemsFromInitialSnapshot(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}): ReadonlyArray<Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>> {
  const authoritative = {
    kind: "snapshot" as const,
    snapshot: input.snapshot,
  };
  if (input.resolvedRepositoryIdentityRoots.length === 0) {
    return [authoritative];
  }
  return [
    authoritative,
    {
      kind: "snapshot" as const,
      snapshot: {
        ...input.snapshot,
        projects: input.snapshot.projects.filter((project) =>
          input.resolvedRepositoryIdentityRoots.includes(project.workspaceRoot),
        ),
        threads: [],
        archivedThreads: [],
      },
      resolvedRepositoryIdentityRoots: [...new Set(input.resolvedRepositoryIdentityRoots)],
    },
  ];
}

/** Resume after HTTP/cache hydration with metadata only, never another full shell body. */
export function shellStreamItemsFromResumeSnapshot(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}): ReadonlyArray<Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>> {
  return shellStreamItemsFromInitialSnapshot(input).filter(
    (item) => item.resolvedRepositoryIdentityRoots !== undefined,
  );
}

/** Keep only the newest stored event per thread within a coalescing window. */
export function coalesceStoredThreadEvents(
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
): ReadonlyArray<OrchestrationV2StoredEvent> {
  const latestByThreadId = new Map<string, OrchestrationV2StoredEvent>();
  for (const stored of events) {
    latestByThreadId.set(stored.event.threadId, stored);
  }
  return Array.from(latestByThreadId.values()).sort(
    (left, right) => left.sequence - right.sequence,
  );
}

/**
 * Converts a committed event and the affected thread's current shell into one
 * delta. `shell` is null when the thread is deleted or unknown.
 */
export function shellStreamItemFromThreadShell(input: {
  readonly stored: Extract<ShellApplicationEvent, { readonly event: unknown }>;
  readonly shell: OrchestrationV2ThreadShell | null;
}): Exclude<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }> {
  const initialMembership = resolveThreadInitialMembership(input.stored.event);
  if (input.shell !== null) {
    if (input.shell.archivedAt !== null) {
      const removedSettled =
        initialMembership === "outside"
          ? undefined
          : (classifyOmittedSettledShell({ ...input.shell, archivedAt: null }) ??
            resolvePreUnsettleSettledSummary(input.stored.event));
      return {
        kind: "thread.removed",
        sequence: input.stored.sequence,
        location: "active",
        threadId: input.shell.id,
        ...(removedSettled !== undefined ? { removedSettled } : {}),
      };
    }
    return {
      kind: "thread.updated",
      sequence: input.stored.sequence,
      location: "active",
      thread: input.shell,
      ...(initialMembership === "outside" ? { enteredActive: true } : {}),
    };
  }

  const removedSettled =
    initialMembership === "outside"
      ? undefined
      : (resolveDeletedSettledSummary(input.stored.event) ??
        resolvePreUnsettleSettledSummary(input.stored.event));
  return {
    kind: "thread.removed",
    sequence: input.stored.sequence,
    location: "active",
    threadId: input.stored.event.threadId,
    ...(removedSettled !== undefined ? { removedSettled } : {}),
  };
}

/** Converts a committed event into an archive-only delta when it changes archive membership. */
export function archivedShellStreamItemFromThreadShell(input: {
  readonly stored: OrchestrationV2StoredEvent;
  readonly shell: OrchestrationV2ThreadShell | null;
}): Exclude<OrchestrationV2ArchivedShellStreamItem, { readonly kind: "snapshot" }> | null {
  if (input.shell !== null && input.shell.archivedAt !== null) {
    return {
      kind: "thread.updated",
      sequence: input.stored.sequence,
      thread: input.shell,
    };
  }
  if (
    input.stored.event.type === "thread.unarchived" ||
    (input.stored.event.type === "thread.deleted" && input.stored.event.payload.archivedAt !== null)
  ) {
    return {
      kind: "thread.removed",
      sequence: input.stored.sequence,
      threadId: input.stored.event.threadId,
    };
  }
  return null;
}
