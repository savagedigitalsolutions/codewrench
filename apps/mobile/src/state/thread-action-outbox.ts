import {
  reportAtomCommandResult,
  runAtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { CommandId, type EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom } from "effect/unstable/reactivity";

import { writeFileAtomically } from "../lib/atomic-file";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import {
  addQueuedThreadAction,
  decodeThreadActionOutbox,
  encodeThreadActionOutbox,
  mergeQueuedThreadActions,
  removeQueuedThreadAction,
  shouldQueueThreadActionFailure,
  threadActionFailureReason,
  withoutQueuedThreadActionSlot,
  type QueuedThreadAction,
  type ThreadActionSendOutcome,
} from "./thread-action-outbox-model";
import { threadEnvironment } from "./threads";
import { workspaceConnections } from "./workspace";

export * from "./thread-action-outbox-model";

const THREAD_ACTION_OUTBOX_FILE = "thread-action-outbox.json";

export const threadActionOutboxAtom = Atom.make<ReadonlyArray<QueuedThreadAction>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:thread-action-outbox"),
);

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** What a caller hands over; the id and time are filled in when it is first tried. */
export type ThreadActionDraft = DistributiveOmit<QueuedThreadAction, "commandId" | "createdAt">;

export type ThreadActionResult =
  | { readonly status: "sent" }
  | { readonly status: "queued" }
  | { readonly status: "failed"; readonly cause: Cause.Cause<unknown> };

async function outboxFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, THREAD_ACTION_OUTBOX_FILE);
}

let loaded: Promise<void> | null = null;
let writes: Promise<void> = Promise.resolve();

/** Reads the saved queue once; queued actions taken before it finishes are kept. */
export function loadThreadActionOutbox(): Promise<void> {
  loaded ??= (async () => {
    try {
      const file = await outboxFile();
      if (!file.exists) return;
      const saved = decodeThreadActionOutbox(await file.text());
      appAtomRegistry.set(
        threadActionOutboxAtom,
        mergeQueuedThreadActions(saved, appAtomRegistry.get(threadActionOutboxAtom)),
      );
    } catch (error) {
      console.warn("[thread-action-outbox] could not read queued actions", error);
    }
  })();
  return loaded;
}

function setQueue(
  update: (queue: ReadonlyArray<QueuedThreadAction>) => ReadonlyArray<QueuedThreadAction>,
): Promise<void> {
  const before = appAtomRegistry.get(threadActionOutboxAtom);
  const next = update(before);
  if (next === before) return writes;
  appAtomRegistry.set(threadActionOutboxAtom, next);
  // Writes wait for the first load so an early write cannot replace the saved queue.
  writes = writes
    .then(() => loadThreadActionOutbox())
    .then(async () => {
      await writeFileAtomically(
        await outboxFile(),
        encodeThreadActionOutbox(appAtomRegistry.get(threadActionOutboxAtom)),
      );
    })
    .catch((error: unknown) => {
      console.warn("[thread-action-outbox] could not save queued actions", error);
    });
  return writes;
}

/** Lands the last queue write before an app update restarts the runtime. */
export function flushThreadActionOutbox(): Promise<void> {
  return writes;
}

export function removeQueuedThreadActions(actions: ReadonlyArray<QueuedThreadAction>): void {
  if (actions.length === 0) return;
  void setQueue((queue) =>
    actions.reduce((rest, action) => removeQueuedThreadAction(rest, action.commandId), queue),
  );
}

export function isThreadActionEnvironmentConnected(environmentId: EnvironmentId): boolean {
  return appAtomRegistry
    .get(workspaceConnections.environmentsAtom)
    .some(
      (environment) =>
        environment.environmentId === environmentId && environment.connectionState === "connected",
    );
}

function runThreadAction(action: QueuedThreadAction): Promise<AtomCommandResult<unknown, unknown>> {
  const environmentId = action.environmentId;
  const base = { threadId: action.threadId, commandId: action.commandId };
  const options = { reportFailure: false };
  switch (action.kind) {
    case "approval":
      return runAtomCommand(
        appAtomRegistry,
        threadEnvironment.respondToApproval,
        {
          environmentId,
          input: { ...base, requestId: action.requestId, decision: action.decision },
        },
        options,
      );
    case "answer":
      return runAtomCommand(
        appAtomRegistry,
        threadEnvironment.respondToUserInput,
        { environmentId, input: { ...base, requestId: action.requestId, answers: action.answers } },
        options,
      );
    case "settle":
      return runAtomCommand(
        appAtomRegistry,
        threadEnvironment.settle,
        { environmentId, input: base },
        options,
      );
    case "snooze":
      return runAtomCommand(
        appAtomRegistry,
        threadEnvironment.snooze,
        { environmentId, input: { ...base, snoozedUntil: action.snoozedUntil } },
        options,
      );
  }
}

function isUnreachable(result: AtomCommandResult<unknown, unknown>): boolean {
  return (
    result._tag === "Failure" &&
    shouldQueueThreadActionFailure(
      Cause.squash(result.cause),
      Cause.hasInterruptsOnly(result.cause),
    )
  );
}

/** Sends one queued action for the drain. */
export async function sendQueuedThreadAction(
  action: QueuedThreadAction,
): Promise<ThreadActionSendOutcome> {
  const result = await runThreadAction(action);
  if (result._tag === "Success") return { status: "sent" };
  if (isUnreachable(result)) return { status: "unreachable" };
  return { status: "rejected", reason: threadActionFailureReason(Cause.squash(result.cause)) };
}

/**
 * Sends an approval, answer, Settle or Snooze now, or keeps it to send when
 * the server is reachable again. A failure the server decided comes back
 * unchanged, so callers keep their existing error handling.
 */
export async function sendOrQueueThreadAction(
  draft: ThreadActionDraft,
  options: {
    readonly reportFailureAs?: string;
    /** A stable id, when the same tap can be replayed (a notification action). */
    readonly commandId?: CommandId;
  } = {},
): Promise<ThreadActionResult> {
  const action = {
    ...draft,
    commandId: options.commandId ?? CommandId.make(uuidv4()),
    createdAt: new Date().toISOString(),
  } as QueuedThreadAction;
  if (!isThreadActionEnvironmentConnected(action.environmentId)) {
    await setQueue((queue) => addQueuedThreadAction(queue, action));
    return { status: "queued" };
  }
  const result = await runThreadAction(action);
  if (result._tag === "Success") {
    void setQueue((queue) => {
      const next = withoutQueuedThreadActionSlot(queue, action);
      return next.length === queue.length ? queue : next;
    });
    return { status: "sent" };
  }
  if (isUnreachable(result)) {
    // The same command id goes out on retry, so a reply lost after the
    // server applied it cannot apply it twice.
    await setQueue((queue) => addQueuedThreadAction(queue, action));
    return { status: "queued" };
  }
  if (options.reportFailureAs !== undefined) {
    reportAtomCommandResult(result, { label: options.reportFailureAs });
  }
  return { status: "failed", cause: result.cause };
}

/** The line callers show when an action is waiting for the connection. */
export const THREAD_ACTION_QUEUED_NOTICE = "Will send when you're back online";
