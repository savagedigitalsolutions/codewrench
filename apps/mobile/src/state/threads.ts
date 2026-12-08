import { useAtomValue } from "@effect/atom-react";
import { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { request } from "@t3tools/client-runtime/rpc";
import { createEnvironmentCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  createThreadEnvironmentAtoms,
  ThreadSnapshotLoader,
} from "@t3tools/client-runtime/state/threads";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSnapshotAtom } from "./shell";
import { threadDetailToShell } from "./thread-detail-shell";
import { isMissingThreadProjectionError } from "./thread-outbox-model";

export const threadEnvironment = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  environmentSnapshotAtom,
);
export const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime);
export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(
  environmentThreads.stateAtom,
);
export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
});

export type LoadedThreadOutboxShell =
  | { readonly status: "present"; readonly thread: EnvironmentThreadShell }
  | { readonly status: "deleted" }
  | { readonly status: "unavailable" };

function projectionToLoadedOutboxShell(
  environmentId: EnvironmentId,
  projection: OrchestrationV2ThreadProjection,
): LoadedThreadOutboxShell {
  return projection.thread.deletedAt !== null
    ? { status: "deleted" }
    : { status: "present", thread: threadDetailToShell(environmentId, projection) };
}

/**
 * Resolves a single thread's shell for outbox delivery when the thread is
 * absent from the active unsettled shell snapshot (for example settled or
 * archived threads). Uses a one-shot bounded snapshot lookup rather than a
 * live thread subscription so deleted threads do not loop WebSocket retries.
 */
export const loadThreadOutboxShell = createEnvironmentCommand(connectionAtomRuntime, {
  label: "mobile-thread-outbox.load-thread-shell",
  execute: (threadId: ThreadId, _registry, environmentId) =>
    Effect.gen(function* () {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const snapshotLoader = yield* ThreadSnapshotLoader;
      const prepared = yield* SubscriptionRef.get(supervisor.prepared);
      if (Option.isNone(prepared)) {
        return { status: "unavailable" } as const;
      }
      const snapshotResult = yield* snapshotLoader.load(prepared.value, threadId);
      switch (snapshotResult._tag) {
        case "present":
          return projectionToLoadedOutboxShell(environmentId, snapshotResult.snapshot.projection);
        case "missing":
          return { status: "deleted" } as const;
        case "unavailable":
          return yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, { threadId }).pipe(
            Effect.match({
              onSuccess: (projection) => projectionToLoadedOutboxShell(environmentId, projection),
              onFailure: (error) =>
                isMissingThreadProjectionError(error)
                  ? ({ status: "deleted" } as const)
                  : ({ status: "unavailable" } as const),
            }),
          );
      }
    }),
});

const EMPTY_THREAD_STATE_ATOM = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE)).pipe(
  Atom.withLabel("mobile-environment-thread:empty"),
);

export function useEnvironmentThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): EnvironmentThreadState {
  const result = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreads.stateAtom(environmentId, threadId)
      : EMPTY_THREAD_STATE_ATOM,
  );
  const state = Option.getOrElse(
    AsyncResult.value(result),
    () => EMPTY_ENVIRONMENT_THREAD_STATE,
  ) as EnvironmentThreadState;
  return state;
}
