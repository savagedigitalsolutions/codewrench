import {
  AGENT_BRIEF_TASK_ID,
  DEFAULT_SERVER_SETTINGS,
  ThreadId,
  type AgentBriefSettings,
  type OrchestrationV2DomainEvent,
  type RunId,
  type ScheduledTask,
} from "@t3tools/contracts";
import {
  decideHeadlineAlert,
  headlineEvents,
  headlineSnapshot,
  INITIAL_HEADLINE_ALERT_STATE,
  type HeadlineAlertState,
  type HeadlineSnapshot,
} from "@t3tools/shared/agentHeadline";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as DevicePush from "../push/DevicePush.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ownsEnding, runQueued } from "../voice/voiceWork.ts";
import * as AgentDirector from "./AgentDirector.ts";
import * as AgentWorkspace from "./AgentWorkspace.ts";
import { collectOwnerHeadlineTasks } from "./agentBriefFacts.ts";
import { AGENT_BRIEF_PROMPT, AGENT_BRIEF_TITLE, briefSchedule } from "./agentBriefPrompt.ts";
import { readBriefRun } from "./agentBriefRun.ts";

const MAX_BRIEF_PUSH_CHARS = 400;
const KEEP_IN_STEP_INTERVAL = "2 minutes";
const HEADLINE_FLUSH_INTERVAL = "1 minute";
const HEADLINE_DEBOUNCE = "3 seconds";

/** The Main agent's conversation the brief runs in, as a scheduled task binds to it. */
interface BriefTarget {
  readonly threadId: ThreadId;
  readonly projectId: ScheduledTask["projectId"];
  readonly modelSelection: ScheduledTask["modelSelection"];
  readonly runtimeMode: ScheduledTask["runtimeMode"];
}

/** The fields of the setting that shape the brief's task. Alert switches do not touch it. */
const briefFieldsEqual = (a: AgentBriefSettings, b: AgentBriefSettings) =>
  a.enabled === b.enabled && Equal.equals(briefSchedule(a), briefSchedule(b));

/**
 * Agents tab > Updates on the server: keeps the morning brief's scheduled task in step with the
 * `agentBrief` setting, sends the free headline alert when something new needs the person, and
 * pushes each brief when it finishes. The brief's task is created only while the setting is on,
 * and turning the setting off pauses it; it is never deleted from here.
 */
export class AgentBrief extends Context.Service<
  AgentBrief,
  {
    /**
     * Applies a change of the setting to the brief's task. `previous` is null at startup, which
     * only creates a missing task for a setting that is on and never re-enables a paused one.
     */
    readonly reconcile: (
      previous: AgentBriefSettings | null,
      next: AgentBriefSettings,
    ) => Effect.Effect<void>;
    /**
     * Holds the task to the setting between changes: pauses it while the setting is off (a failed
     * pause is retried), resumes a turn-on that was waiting for a Main agent, and follows Main
     * when it changes. Runs every two minutes.
     */
    readonly keepInStep: Effect.Effect<void>;
    /** Looks at the counts now and sends the headline if it is due. Returns what was sent. */
    readonly checkHeadline: Effect.Effect<string | null>;
    /** Pushes a finished brief run once. False when the run was not a brief or was pushed. */
    readonly pushBrief: (threadId: ThreadId, runId: RunId) => Effect.Effect<boolean>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/agents/AgentBrief") {}

const quiet =
  (message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>, fallback: A) =>
    effect.pipe(
      Effect.orDie,
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning(message, { cause: Cause.pretty(cause) }).pipe(Effect.as(fallback)),
      ),
    );

/** A headline need as `threadEnding` names it. A plan that waits was reported as a finished run. */
const needEnding = (threadId: string, needKey: string) =>
  needKey
    .slice(threadId.length + 1)
    .replace(/^request:/, "asked:")
    .replace(/^plan:/, "completed:");

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const tasks = yield* ScheduledTaskService.ScheduledTaskService;
  const director = yield* AgentDirector.AgentDirector;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const push = yield* DevicePush.DevicePush;
  const relay = yield* AgentAwarenessRelay.AgentAwarenessRelay;
  const sql = yield* SqlClient.SqlClient;
  const taskLock = yield* Semaphore.make(1);
  const headlineLock = yield* Semaphore.make(1);

  // CodeWrench Connect first: production phones get alerts that way. The direct path then skips
  // every phone the relay took, so one registered both ways still hears it once.
  const sendSummary = (alert: DevicePush.SummaryAlert) =>
    relay
      .sendSummary({
        title: alert.title,
        body: alert.body,
        collapseId: alert.collapseId,
        threadId: alert.threadId ?? null,
      })
      .pipe(Effect.flatMap((reachedByRelay) => push.sendSummary(alert, reachedByRelay)));

  // Main's conversation the brief task runs in, so only its finished runs are looked at.
  let briefThreadId: string | null = null;
  // The setting was turned on while there was no Main conversation; resume once there is.
  let waitingForMain = false;

  const mainTarget = Effect.gen(function* () {
    const { config } = yield* director.snapshot;
    if (config.agentId === null) return null;
    const agent = yield* agents.read(config.agentId);
    if (agent.archivedAt || agent.primaryThreadId === null) return null;
    const threadId = ThreadId.make(agent.primaryThreadId);
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null || shell.archivedAt !== null) return null;
    return {
      threadId,
      projectId: shell.projectId,
      modelSelection: shell.modelSelection,
      runtimeMode: shell.runtimeMode,
    } satisfies BriefTarget;
  }).pipe(Effect.orElseSucceed((): BriefTarget | null => null));

  const findTask = tasks.list().pipe(
    Effect.map(({ tasks: all }) => all.find((task) => task.id === AGENT_BRIEF_TASK_ID)),
    Effect.tap((task) =>
      Effect.sync(() => {
        briefThreadId = task?.threadId ?? null;
      }),
    ),
  );

  const save = (target: BriefTarget, setting: AgentBriefSettings, enabled: boolean) =>
    tasks
      .upsert({
        id: AGENT_BRIEF_TASK_ID,
        title: AGENT_BRIEF_TITLE,
        prompt: AGENT_BRIEF_PROMPT,
        enabled,
        schedule: briefSchedule(setting),
        projectId: target.projectId,
        threadId: target.threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: target.modelSelection,
        runtimeMode: target.runtimeMode,
        interactionMode: "default",
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            briefThreadId = target.threadId;
            if (enabled) waitingForMain = false;
          }),
        ),
      );

  // The brief follows Main: its conversation, project, model and permissions.
  const bindingMatches = (task: ScheduledTask, target: BriefTarget, setting: AgentBriefSettings) =>
    task.threadId === target.threadId &&
    task.projectId === target.projectId &&
    task.runtimeMode === target.runtimeMode &&
    Equal.equals(task.modelSelection, target.modelSelection) &&
    task.prompt === AGENT_BRIEF_PROMPT &&
    Equal.equals(task.schedule, briefSchedule(setting));

  const pause = (task: ScheduledTask | undefined) =>
    task?.enabled ? tasks.setEnabled({ id: AGENT_BRIEF_TASK_ID, enabled: false }) : Effect.void;

  const reconcile: AgentBrief["Service"]["reconcile"] = (previous, next) =>
    quiet("could not update the morning brief's schedule")(
      taskLock.withPermit(
        Effect.gen(function* () {
          if (previous !== null && briefFieldsEqual(previous, next)) return;
          const existing = yield* findTask;
          if (!next.enabled) {
            waitingForMain = false;
            // Paused, never deleted: a run in flight finishes and the task keeps its history.
            yield* pause(existing);
            return;
          }
          // At startup a task paused in Schedules stays paused; a change of the setting, or a
          // turn-on still waiting for Main, turns it back on.
          const turnOn = previous !== null || existing === undefined;
          const target = yield* mainTarget;
          if (target === null) {
            if (turnOn) waitingForMain = true;
            yield* Effect.logInfo("morning brief is on, but there is no Main agent conversation");
            return;
          }
          const enabled = turnOn ? true : (existing?.enabled ?? true);
          if (
            existing !== undefined &&
            existing.enabled === enabled &&
            bindingMatches(existing, target, next)
          )
            return;
          yield* save(target, next, enabled);
        }),
      ),
      undefined,
    );

  const keepInStep: AgentBrief["Service"]["keepInStep"] = quiet(
    "could not check the morning brief's schedule",
  )(
    taskLock.withPermit(
      Effect.gen(function* () {
        const current = (yield* settings.getSettings).agentBrief;
        const existing = yield* findTask;
        if (!current.enabled) {
          // A pause that failed when the setting changed is retried here.
          yield* pause(existing);
          return;
        }
        if (existing === undefined ? !waitingForMain : !existing.enabled && !waitingForMain) return;
        const target = yield* mainTarget;
        if (target === null) return;
        const enabled = existing === undefined || existing.enabled || waitingForMain;
        if (
          existing !== undefined &&
          existing.enabled === enabled &&
          bindingMatches(existing, target, current)
        )
          return;
        yield* save(target, current, enabled);
      }),
    ),
    undefined,
  );

  let previousSnapshot: HeadlineSnapshot | null = null;
  let alertState: HeadlineAlertState = INITIAL_HEADLINE_ALERT_STATE;

  const checkHeadline: AgentBrief["Service"]["checkHeadline"] = quiet(
    "could not check the headline alert",
  )(
    headlineLock.withPermit(
      Effect.gen(function* () {
        const { agentBrief: preferences, director2 } = yield* settings.getSettings;
        if (!preferences.notifyNeedsYou && !preferences.notifyDone && !preferences.notifyFailed) {
          // Nothing is wanted: read nothing, and start from a fresh baseline when it is again.
          previousSnapshot = null;
          alertState = INITIAL_HEADLINE_ALERT_STATE;
          return null;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const tasks = yield* collectOwnerHeadlineTasks({ threads, agents, director, sql }, nowMs);
        // Main's own runs (the brief among them) are not news: the brief has its own alert.
        const counted = tasks.map((task) =>
          task.id === briefThreadId ? { ...task, finishedRunKey: null } : task,
        );
        const snapshot = headlineSnapshot(counted);
        // How work asked for on a Director call ends has its own alert: it counts here, but is
        // not news. Whatever its thread does after that is.
        const asked = director2.voiceDirectorReportsBack
          ? yield* sql<{
              readonly thread_id: string;
              readonly state: string;
              readonly result_key: string | null;
            }>`
              SELECT thread_id, state, result_key FROM director_voice_work
              WHERE thread_id IS NOT NULL AND NOT ${runQueued(sql)}
            `.pipe(Effect.orElseSucceed(() => []))
          : [];
        const askedByThread = Map.groupBy(asked, (row) => row.thread_id);
        const reported = headlineSnapshot(
          counted.flatMap((task) => {
            const rows = askedByThread.get(task.id);
            if (rows === undefined) return [];
            const owned = (key: string) => rows.some((row) => ownsEnding(row, key));
            const { need, finishedRunKey } = task;
            return {
              ...task,
              need: need && owned(needEnding(task.id, need.key)) ? need : null,
              finishedRunKey:
                finishedRunKey && owned(`completed:${finishedRunKey}`) ? finishedRunKey : null,
            };
          }),
        );
        const events = headlineEvents(
          previousSnapshot && {
            ...previousSnapshot,
            needKeys: new Map([...previousSnapshot.needKeys, ...reported.needKeys]),
            finishedRuns: new Map([...previousSnapshot.finishedRuns, ...reported.finishedRuns]),
          },
          snapshot,
        );
        previousSnapshot = snapshot;
        const decision = decideHeadlineAlert({
          state: alertState,
          events,
          snapshot,
          nowMs,
          preferences,
        });
        alertState = decision.state;
        if (decision.text === null) return null;
        const target = yield* mainTarget;
        yield* sendSummary({
          title: "Your agents",
          body: decision.text,
          collapseId: "agent-headline",
          threadId: target?.threadId ?? null,
        });
        return decision.text;
      }),
    ),
    null,
  );

  const pushedBriefRuns = new Set<RunId>();

  const pushBrief: AgentBrief["Service"]["pushBrief"] = (threadId, runId) =>
    quiet("could not push the morning brief")(
      Effect.gen(function* () {
        if (pushedBriefRuns.has(runId)) return false;
        const brief = yield* readBriefRun(threads, threadId, runId);
        if (brief === null || !ThreadManagementService.isTerminalRunStatus(brief.status))
          return false;
        pushedBriefRuns.add(runId);
        const body =
          brief.status === "completed"
            ? (brief.text ?? "Your brief is ready in Main.")
            : "The brief could not finish. Open Main to see why.";
        yield* sendSummary({
          title: AGENT_BRIEF_TITLE,
          body:
            body.length > MAX_BRIEF_PUSH_CHARS ? `${body.slice(0, MAX_BRIEF_PUSH_CHARS)}...` : body,
          collapseId: "agent-brief",
          threadId,
        });
        return true;
      }),
      false,
    );

  const start: AgentBrief["Service"]["start"] = Effect.fn("AgentBrief.start")(function* () {
    // Subscribe before reading, so a change landing in between is not missed.
    const changes = yield* settings.subscribeChanges;
    let last = (yield* settings.getSettings.pipe(
      Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
    )).agentBrief;
    yield* reconcile(null, last);
    // Each change is applied against the value before it.
    yield* forkParked(
      Stream.runForEach(changes, (next) => {
        const previous = last;
        last = next.agentBrief;
        return reconcile(previous, next.agentBrief);
      }),
    );
    yield* forkParked(
      keepInStep.pipe(Effect.repeat(Schedule.spaced(KEEP_IN_STEP_INTERVAL)), Effect.asVoid),
    );

    // Alerts need a phone to go to; without push credentials there is nothing more to do.
    const { ios } = yield* push.status;
    if (!ios) return;
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event: OrchestrationV2DomainEvent) =>
        event.type === "run.updated" &&
        event.payload.threadId === briefThreadId &&
        ThreadManagementService.isTerminalRunStatus(event.payload.status)
          ? pushBrief(event.payload.threadId, event.payload.id)
          : Effect.void,
      ),
    );
    yield* checkHeadline;
    yield* forkParked(
      Stream.runForEach(
        threads.streamDomainEvents.pipe(
          Stream.filter(AgentAwarenessRelay.shouldPublishAgentAwarenessEvent),
          Stream.debounce(HEADLINE_DEBOUNCE),
        ),
        () => checkHeadline,
      ),
    );
    // A change that arrived inside the quiet interval goes out once the interval has passed.
    yield* forkParked(
      Effect.suspend(() => (alertState.pending.size > 0 ? checkHeadline : Effect.void)).pipe(
        Effect.repeat(Schedule.spaced(HEADLINE_FLUSH_INTERVAL)),
        Effect.asVoid,
      ),
    );
  });

  return AgentBrief.of({ reconcile, keepInStep, checkHeadline, pushBrief, start });
});

export const layer = Layer.effect(AgentBrief, make);
