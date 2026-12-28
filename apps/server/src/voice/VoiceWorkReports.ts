import {
  type DirectorBoardError,
  type DirectorInitiativeId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import type { RelayAgentAwarenessPhase } from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import { directorItemIdOfThread } from "../director/DirectorDispatch.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import { isDraftItem } from "../director/draftItems.ts";
import { isUrgentQuestion, type UrgencyView } from "../director/DirectorUrgency.ts";
import { restartStopKind } from "../orchestration-v2/RestartStop.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as DevicePush from "../push/DevicePush.ts";
import { shouldPublishAgentAwarenessEvent } from "../relay/AgentAwarenessRelay.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  DRAFT_KEY,
  LEFT_STOPPED_MS,
  runQueued,
  safeWorkTitle,
  threadEnding,
  workSentence,
  workTopicId,
  type VoiceWorkEnding,
  type VoiceWorkKind,
  type VoiceWorkState,
} from "./voiceWork.ts";

/** One check covers every change this close together. */
const GATHER_CHANGES = Duration.seconds(2);
/** Only for what no event announces: a run that stopped and was never picked up. */
const RECHECK = Duration.minutes(5);
const MISSING_THREAD_MS = 10 * 60_000;
/** A call that vanished without hanging up gives back what it had not finished saying. */
const CLAIM_MS = 10 * 60_000;
const KEEP_DAYS = 90;
/** An alert that quiet hours or a missing push key held back is news for this long. */
const ALERT_HOURS = 24;

export interface VoiceWorkRequest {
  readonly callId: string;
  readonly kind: VoiceWorkKind;
  readonly threadId?: ThreadId;
  /** The run that answers it, when the thread may be busy with another one first. */
  readonly runId?: RunId;
  readonly initiativeId?: DirectorInitiativeId;
  readonly title: string;
  /** When it was asked for: before the work was started, so its first run always counts. */
  readonly askedAtMs: number;
}

export interface VoiceWorkResult {
  readonly id: string;
  readonly key: string;
  readonly sentence: string;
}

/**
 * Remembers work asked for on a Director call, sends one alert when it finishes, fails or gets
 * stuck, and hands the result to the next call. Reads what the server already records and starts,
 * answers and approves nothing. Does nothing while its switch is off.
 */
export class VoiceWorkReports extends Context.Service<
  VoiceWorkReports,
  {
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    readonly check: Effect.Effect<void>;
    readonly switchedOn: Effect.Effect<boolean>;
    readonly track: (request: VoiceWorkRequest) => Effect.Effect<void>;
    /**
     * Up to `limit` results nobody has been told, the one for `topicId` first. They stay with
     * this call until `settle`, so a second device cannot say them at the same time.
     */
    readonly take: (
      callId: string,
      limit: number,
      topicId?: string,
    ) => Effect.Effect<{ readonly results: ReadonlyArray<VoiceWorkResult>; readonly more: number }>;
    /** Marks what was heard as told and gives the rest of this call's results back. */
    readonly settle: (callId: string, heard: ReadonlyArray<VoiceWorkResult>) => Effect.Effect<void>;
  }
>()("t3/voice/VoiceWorkReports") {}

interface WorkRow {
  readonly id: string;
  readonly kind: VoiceWorkKind;
  readonly thread_id: string | null;
  readonly initiative_id: string | null;
  readonly title: string;
  readonly state: VoiceWorkState;
  readonly result_key: string | null;
  readonly created_at: string;
}

/** `quiet`: the alert for this is already someone else's. */
type Ending = VoiceWorkEnding & { readonly quiet?: boolean };

const ALERTS: Record<
  Exclude<VoiceWorkState, "open" | "stopped">,
  { readonly title: string; readonly phase: RelayAgentAwarenessPhase }
> = {
  done: { title: "Work You Asked For Is Done", phase: "completed" },
  failed: { title: "Work You Asked For Failed", phase: "failed" },
  stuck: { title: "Work You Asked For Is Stuck", phase: "waiting_for_input" },
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Crypto.Crypto;
  const settings = yield* ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const store = yield* DirectorStore.DirectorStore;
  const push = yield* DevicePush.DevicePush;
  const startedAtMs = (yield* DateTime.now).epochMilliseconds;
  const lock = yield* Semaphore.make(1);
  const wake = yield* Queue.sliding<void>(1);
  /** What the open rows wait for, so other threads' events cost nothing. */
  const watched = new Set<string>();
  const claims = new Map<string, { readonly callId: string; readonly atMs: number }>();

  const switchedOn = settings.getSettings.pipe(
    Effect.map(({ director2 }) => director2.voiceDirectorReportsBack),
    Effect.orElseSucceed(() => false),
  );
  const logged =
    <A>(message: string, fallback: A) =>
    <E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(message, { cause: Cause.pretty(cause) }).pipe(Effect.as(fallback)),
        ),
      );

  const endingOfThread = Effect.fnUntraced(function* (row: WorkRow, nowMs: number) {
    const threadId = ThreadId.make(row.thread_id!);
    const askedAtMs = Date.parse(row.created_at);
    const stopped = { state: "stopped", key: "stopped" } as const;
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null) return nowMs - askedAtMs > MISSING_THREAD_MS ? stopped : null;
    const ending = threadEnding(shell, askedAtMs);
    if (ending !== null) return ending;
    if (shell.archivedAt !== null) return stopped;
    const status = shell.activityRunStatus ?? shell.status;
    const endedAt = shell.latestRunCompletedAt ?? shell.updatedAt;
    if (shell.latestRunId === null || DateTime.toEpochMillis(endedAt) < askedAtMs) return null;
    // The server's own restart also leaves "cancelled", and usually resumes the work.
    const cutByRestart = status === "cancelled" && shell.stoppedByRestart === true;
    if ((status === "cancelled" && !cutByRestart) || status === "rolled_back") return stopped;
    if (status !== "interrupted" && !cutByRestart) return null;
    const runId: RunId = shell.latestRunId;
    const stops = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [runId],
      turnItemTypes: ["run_interrupt_request"],
    });
    if (restartStopKind(runId, stops.turnItems) === "person") return stopped;
    // A server restart resumes most work in a new run, so give it time to, counted from the start.
    return nowMs - Math.max(DateTime.toEpochMillis(endedAt), startedAtMs) > LEFT_STOPPED_MS
      ? ({ state: "stuck", key: `interrupted:${runId}`, phase: "failed" } as const)
      : null;
  });

  const endingOfOutcome = Effect.fnUntraced(function* (
    row: WorkRow,
    nowMs: number,
  ): Effect.fn.Return<Ending | null, SqlError | DirectorBoardError> {
    const id = row.initiative_id!;
    const [outcome] = yield* sql<{ readonly status: string }>`
      SELECT status FROM director_initiatives WHERE id = ${id}`;
    if (outcome === undefined) return { state: "stopped", key: "stopped" };
    if (outcome.status === "done") return { state: "done", key: `done:${id}` };
    if (outcome.status === "cancelled") {
      const [last] = yield* sql<{ readonly actor: string }>`
        SELECT actor FROM director_events WHERE initiative_id = ${id} AND item_id IS NULL
        ORDER BY sequence DESC LIMIT 1`;
      return last?.actor === "owner" || last?.actor === "voice"
        ? { state: "stopped", key: "stopped" }
        : { state: "failed", key: `cancelled:${id}` };
    }
    const jobs = yield* sql<{
      readonly id: string;
      readonly state: string;
      readonly question: string | null;
      readonly questionKind: UrgencyView["questionKind"];
      readonly lastError: string | null;
      readonly priority: UrgencyView["priority"];
      readonly updatedAt: string;
    }>`
      SELECT id, state, question, question_kind AS "questionKind", last_error AS "lastError", priority,
        updated_at AS "updatedAt"
      FROM director_items WHERE initiative_id = ${id} ORDER BY updated_at`;
    const asking = jobs.find((job) => job.state === "needs_owner");
    if (asking !== undefined) {
      const sourceKey = (yield* store.sourceKeys([asking.id])).get(asking.id) ?? null;
      return {
        state: "stuck",
        key: `asked:${asking.id}:${Hash.string(asking.question ?? "")}`,
        // Urgent questions already send their own alert.
        quiet: isUrgentQuestion({ ...asking, sourceKey }),
      };
    }
    const newest = jobs.at(-1);
    if (
      newest === undefined ||
      outcome.status !== "active" ||
      jobs.some((job) => !["done", "failed", "cancelled"].includes(job.state)) ||
      // The planner may still add the next job.
      nowMs - Date.parse(newest.updatedAt) < LEFT_STOPPED_MS
    )
      return null;
    if (jobs.some((job) => job.state === "failed")) return { state: "failed", key: `failed:${id}` };
    return jobs.some((job) => job.state === "done")
      ? { state: "done", key: `done:${id}` }
      : { state: "stopped", key: "stopped" };
  });

  /** A draft message ends with its card, not with the worker's first run. Undefined for other work. */
  const endingOfDraft = Effect.fnUntraced(function* (row: WorkRow) {
    const id = row.thread_id === null ? null : directorItemIdOfThread(row.thread_id);
    if (id === null) return undefined;
    const [item] = yield* sql<{
      readonly spec: string;
      readonly state: string;
      readonly question: string | null;
      readonly questionKind: UrgencyView["questionKind"];
    }>`
      SELECT spec, state, question, question_kind AS "questionKind"
      FROM director_items WHERE id = ${id}`;
    if (item === undefined || !isDraftItem(item)) return undefined;
    const ending = (state: Ending["state"], what: string = state): Ending => ({
      state,
      key: `${DRAFT_KEY}${what}`,
    });
    if (item.state === "done" || item.questionKind === "confirm_done") return ending("done");
    if (item.state === "needs_owner" && item.questionKind !== "allow")
      return ending("stuck", `asked:${Hash.string(item.question ?? "")}`);
    // Closed on screen after its question: the person knows.
    if (item.state === "failed") return ending(row.state === "stuck" ? "stopped" : "failed");
    return item.state === "cancelled" ? ending("stopped") : null;
  });

  const alertsSince = (now: DateTime.DateTime) =>
    DateTime.formatIso(DateTime.subtract(now, { hours: ALERT_HOURS }));

  /**
   * Sends the alert for a saved result. Marked first: a crash in between never sends it twice.
   * The mark is taken back only when no phone was asked to show it and one still should.
   */
  const alert = Effect.fnUntraced(function* (
    row: Pick<WorkRow, "id" | "kind" | "title" | "thread_id">,
    ending: Ending,
    now: DateTime.Utc,
  ) {
    if (ending.state === "stopped") return;
    const at = DateTime.formatIso(now);
    const mine = yield* sql`
      UPDATE director_voice_work SET pushed_at = ${at}
      WHERE id = ${row.id} AND result_key = ${ending.key} AND pushed_at IS NULL
        AND announced_at IS NULL AND result_at > ${alertsSince(now)}
      RETURNING id`;
    if (mine.length === 0 || ending.quiet) return;
    const { title, phase } = ALERTS[ending.state];
    const delivery = yield* push.sendSummary({
      title,
      body: workSentence({ ...row, ...ending }),
      collapseId: `voice-work-${row.id}`,
      threadId: row.thread_id === null ? null : ThreadId.make(row.thread_id),
      phase: ending.phase ?? phase,
      topicId: workTopicId(row.id),
    });
    if (delivery === "held")
      yield* sql`
        UPDATE director_voice_work SET pushed_at = NULL
        WHERE id = ${row.id} AND result_key = ${ending.key} AND pushed_at = ${at}`;
  });

  const checkRow = Effect.fnUntraced(function* (row: WorkRow) {
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    if (row.state === "done" || row.state === "failed")
      return yield* alert(row, { state: row.state, key: row.result_key! }, now);
    const draft = yield* endingOfDraft(row);
    const ending: Ending | null =
      draft !== undefined
        ? draft
        : yield* row.kind === "outcome"
            ? endingOfOutcome(row, now.epochMilliseconds)
            : endingOfThread(row, now.epochMilliseconds);
    // `created_at` moves when the same thread is asked again, so an old reading never lands on it.
    const same = sql`id = ${row.id} AND created_at = ${row.created_at}`;
    if (ending === null) {
      // Its question was answered. The key stays, so the same one cannot come round again.
      if (row.state === "stuck")
        yield* sql`UPDATE director_voice_work SET state = 'open', updated_at = ${at} WHERE ${same}`;
      return;
    }
    if (ending.key !== row.result_key)
      yield* sql`
        UPDATE director_voice_work SET state = ${ending.state}, result_key = ${ending.key},
          result_at = ${at}, pushed_at = NULL, announced_at = NULL, updated_at = ${at}
        WHERE ${same}`;
    else if (ending.state !== row.state)
      yield* sql`
        UPDATE director_voice_work SET state = ${ending.state}, updated_at = ${at} WHERE ${same}`;
    yield* alert(row, ending, now);
  });

  const check = Effect.gen(function* () {
    if (!(yield* switchedOn)) return;
    const rows = yield* sql<WorkRow & { readonly queued: number }>`
      SELECT id, kind, thread_id, initiative_id, title, state, result_key, created_at,
        ${runQueued(sql)} AS queued
      FROM director_voice_work
      WHERE state IN ('open', 'stuck') OR (state IN ('done', 'failed') AND pushed_at IS NULL
        AND announced_at IS NULL AND result_at > ${alertsSince(yield* DateTime.now)})
      ORDER BY created_at`;
    for (const row of rows) watched.add(row.thread_id ?? row.initiative_id ?? row.id);
    yield* Effect.forEach(
      // Until its own run starts, whatever ends in the thread is not this work's.
      rows.filter(({ queued }) => !queued),
      (row) =>
        checkRow(row).pipe(logged<void>("a Director call's work could not be checked", undefined)),
      { discard: true },
    );
  }).pipe(
    lock.withPermits(1),
    logged<void>("work asked for on Director calls could not be checked", undefined),
  );

  const track = (request: VoiceWorkRequest) =>
    Effect.gen(function* () {
      if (!(yield* switchedOn)) return;
      const at = DateTime.formatIso(DateTime.makeUnsafe(request.askedAtMs));
      const threadId = request.threadId ?? null;
      const runId = request.runId ?? null;
      const initiativeId = request.initiativeId ?? null;
      const title = safeWorkTitle(request.title);
      // Asked for again while the first request is still open: one piece of work, one report.
      const taken = yield* sql`
        UPDATE director_voice_work SET call_id = ${request.callId}, title = ${title}, run_id = ${runId},
          state = 'open', result_key = NULL, result_at = NULL, pushed_at = NULL,
          announced_at = NULL, created_at = ${at}, updated_at = ${at}
        WHERE state IN ('open', 'stuck')
          AND (thread_id = ${threadId} OR initiative_id = ${initiativeId})
        RETURNING id`;
      if (taken.length === 0)
        yield* sql`
          INSERT INTO director_voice_work
            (id, call_id, kind, thread_id, run_id, initiative_id, title, state, created_at, updated_at)
          VALUES (${yield* crypto.randomUUIDv4}, ${request.callId}, ${request.kind}, ${threadId},
            ${runId}, ${initiativeId}, ${title}, 'open', ${at}, ${at})`;
      const oldest = DateTime.subtract(yield* DateTime.now, { days: KEEP_DAYS });
      yield* sql`DELETE FROM director_voice_work WHERE updated_at < ${DateTime.formatIso(oldest)}`;
      const target = threadId ?? initiativeId;
      if (target !== null) watched.add(target);
      // It may already have ended.
      yield* Queue.offer(wake, undefined);
    }).pipe(logged<void>("work asked for on a Director call was not recorded", undefined));

  const nothing = { results: [] as ReadonlyArray<VoiceWorkResult>, more: 0 };
  const take = (callId: string, limit: number, topicId?: string) =>
    Effect.gen(function* () {
      if (!(yield* switchedOn)) return nothing;
      const nowMs = (yield* DateTime.now).epochMilliseconds;
      const rows = yield* sql<WorkRow>`
        SELECT id, kind, title, state, result_key FROM director_voice_work
        WHERE state IN ('stuck', 'failed', 'done') AND announced_at IS NULL
        ORDER BY CASE state WHEN 'stuck' THEN 0 WHEN 'failed' THEN 1 ELSE 2 END, result_at DESC`;
      const free = rows.filter(({ id }) => {
        const claim = claims.get(id);
        return !claim || claim.callId === callId || nowMs - claim.atMs > CLAIM_MS;
      });
      const topic = free.filter((row) => workTopicId(row.id) === topicId);
      const chosen = [...topic, ...free.filter((row) => !topic.includes(row))].slice(0, limit);
      for (const row of chosen) claims.set(row.id, { callId, atMs: nowMs });
      return {
        results: chosen.map((row) => ({
          id: row.id,
          key: row.result_key!,
          sentence: workSentence({ ...row, key: row.result_key }),
        })),
        more: free.length - chosen.length,
      };
    }).pipe(logged("results for a Director call could not be read", nothing));

  const settle = (callId: string, heard: ReadonlyArray<VoiceWorkResult>) =>
    Effect.gen(function* () {
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* Effect.forEach(
        heard,
        // A newer result for the same work has another key and is still to be told.
        ({ id, key }) => sql`
          UPDATE director_voice_work SET announced_at = ${at}, updated_at = ${at}
          WHERE id = ${id} AND result_key = ${key} AND announced_at IS NULL`,
        { discard: true },
      );
    }).pipe(
      logged<void>("a told result was not recorded", undefined),
      Effect.andThen(
        Effect.sync(() => {
          for (const [id, claim] of claims) if (claim.callId === callId) claims.delete(id);
        }),
      ),
    );

  const start = Effect.gen(function* () {
    const ring = Queue.offer(wake, undefined).pipe(Effect.asVoid);
    yield* forkParked(
      check.pipe(
        Effect.andThen(
          Queue.take(wake).pipe(
            Effect.andThen(Effect.sleep(GATHER_CHANGES)),
            Effect.andThen(check),
            Effect.forever,
          ),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event) =>
        watched.has(event.threadId) && shouldPublishAgentAwarenessEvent(event) ? ring : Effect.void,
      ).pipe(Effect.ignoreCause({ log: true })),
    );
    yield* forkParked(
      Stream.runForEach(store.changes, () => (watched.size > 0 ? ring : Effect.void)),
    );
    yield* forkParked(ring.pipe(Effect.repeat(Schedule.spaced(RECHECK))));
  });

  return VoiceWorkReports.of({ start, check, switchedOn, track, take, settle });
});

export const layer = Layer.effect(VoiceWorkReports, make);
