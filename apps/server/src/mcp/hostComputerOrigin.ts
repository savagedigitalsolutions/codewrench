import type { HostComputerRequester, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  heldByAutomation,
  isOwnersRun,
  ORIGIN_RECORDS,
  type OriginRecords,
} from "./hostComputerRuns.ts";

type StartedBy = NonNullable<HostComputerRequester["startedBy"]>;
/**
 * Who set the thread's current run going. `owner` only when the one active run was started by the
 * owner's own message and everything steered into it since was theirs too. A continued, recovered
 * or restarted run, a wake-up, another agent's message, any run on a token automation has held
 * and anything unclear are `automation`. A sub-agent the owner's own run started inside the provider
 * counts as that run: it cannot be told apart from it.
 */
export function runStartedBy(records: OriginRecords, tokenIssuedAt: number): StartedBy {
  const active = records.runs.filter(ThreadManagement.isActiveRun);
  const run = active[0];
  if (run === undefined || active.length !== 1) return "automation";
  return isOwnersRun(records, run) && !heldByAutomation(records, run, tokenIssuedAt)
    ? "owner"
    : "automation";
}

/** Who set the current run going and, for the owner's own run, when they last wrote to it. */
export interface RunOrigin {
  readonly startedBy: StartedBy;
  /** Server time in ISO form. The broker compares it with the last time the owner pressed Stop. */
  readonly ownerMessageAt?: string;
}

const runOrigin = (records: OriginRecords, tokenIssuedAt: number): RunOrigin => {
  const startedBy = runStartedBy(records, tokenIssuedAt);
  const run = records.runs.find(ThreadManagement.isActiveRun);
  if (startedBy !== "owner" || run === undefined) return { startedBy };
  const written = records.messages
    .filter(
      (message) =>
        message.role === "user" && (message.id === run.userMessageId || message.runId === run.id),
    )
    .flatMap(({ ownerWroteAt }) => (ownerWroteAt ? [DateTime.formatIso(ownerWroteAt)] : []))
    .toSorted();
  const newest = written.at(-1);
  return newest === undefined ? { startedBy } : { startedBy, ownerMessageAt: newest };
};

/** Reads the origin of the run the calling token is serving. A failed read counts as automation. */
export const readRunOrigin = Effect.fn("HostComputer.readRunOrigin")(function* (scope: {
  readonly threadId: ThreadId;
  readonly issuedAt: number;
}) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  return yield* threads
    .getThreadRecords(scope.threadId, ORIGIN_RECORDS, { messageRoles: ["user"] })
    .pipe(
      Effect.map((records) => runOrigin(records, scope.issuedAt)),
      Effect.orElseSucceed((): RunOrigin => ({ startedBy: "automation" })),
    );
});
