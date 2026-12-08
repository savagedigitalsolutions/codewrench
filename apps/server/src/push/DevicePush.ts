import { isDirectorPlannerThread, isDirectorWorkerThread } from "@t3tools/contracts";
import {
  DevicePushError,
  DevicePushRegistration,
  type DevicePushStatus,
  type DevicePushUnregisterInput,
  type EnvironmentId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type Project,
  type ThreadId,
} from "@t3tools/contracts";
import type {
  RelayAgentActivityState,
  RelayAgentAwarenessPhase,
  RelayAgentAwarenessPreferences,
} from "@t3tools/contracts/relay";
import {
  buildAgentAwarenessDeepLink,
  projectThreadAwarenessV2,
} from "@t3tools/shared/agentAwareness";
import { truncateAtWord } from "@t3tools/shared/String";
import {
  decideThreadNotification,
  registeredQuietHoursAt,
  threadMutedOnDevice,
} from "@t3tools/shared/threadNotificationPolicy";
import {
  assistantTextFromLatestMessage,
  notificationSubtitle,
} from "@t3tools/shared/threadNotificationText";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentTasks from "../agents/AgentTasks.ts";
import { readBriefRun } from "../agents/agentBriefRun.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  makeAgentAwarenessPublishWorker,
  shouldPublishAgentAwarenessEvent,
} from "../relay/AgentAwarenessRelay.ts";
import { forkParked } from "../serverActivation.ts";
import { quietWhilePutAway } from "./threadPutAway.ts";
import {
  isDeadApnsToken,
  makeApnsProviderToken,
  sendApnsAlert,
  type ApnsCredentials,
} from "./apns.ts";

/**
 * Sends agent notifications from this environment straight to the phones
 * registered with it. It is the pairing-only counterpart of the hosted relay:
 * no account, no relay link, and each environment notifies on its own.
 */
export class DevicePush extends Context.Service<
  DevicePush,
  {
    readonly status: Effect.Effect<DevicePushStatus>;
    readonly register: (input: DevicePushRegistration) => Effect.Effect<void, DevicePushError>;
    readonly unregister: (input: DevicePushUnregisterInput) => Effect.Effect<void, DevicePushError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /**
     * An alert about the agents as a whole (the headline, the morning brief) to every phone
     * with notifications on. The caller decides when; this only delivers. Devices in
     * `reachedByRelay` already have it from CodeWrench Connect and are skipped.
     */
    readonly sendSummary: (
      alert: SummaryAlert,
      reachedByRelay?: ReadonlySet<string>,
    ) => Effect.Effect<void>;
  }
>()("t3/push/DevicePush") {}

export interface SummaryAlert {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly body: string;
  /** A newer alert with the same id replaces the older one on the phone. */
  readonly collapseId: string;
  /** The conversation a tap opens: Main's, when there is one. */
  readonly threadId?: ThreadId | null | undefined;
  /** What the alert is about, when the phone has its own switch for it. */
  readonly event?: "director_ask" | undefined;
  /** The specific Director decision key to open on tap when no threadId is attached. */
  readonly decisionKey?: string | undefined;
}

const ApnsEnvConfig = Config.all({
  teamId: Config.String("CODEWRENCH_APNS_TEAM_ID"),
  keyId: Config.String("CODEWRENCH_APNS_KEY_ID"),
  keyFile: Config.String("CODEWRENCH_APNS_KEY_FILE"),
}).pipe(Config.option);

// APNs rejects provider tokens older than an hour and throttles ones minted too often.
const PROVIDER_TOKEN_LIFETIME_MS = 45 * 60 * 1_000;
const MAX_TEXT_LENGTH = 120;

const decodeDevice = Schema.decodeUnknownEffect(Schema.fromJsonString(DevicePushRegistration));
const encodeDevice = Schema.encodeSync(Schema.fromJsonString(DevicePushRegistration));
const storageFailure = () => new DevicePushError({ reason: "storage" });

const isAttentionPhase = (phase: RelayAgentAwarenessPhase) =>
  phase === "waiting_for_approval" || phase === "waiting_for_input";
const isTerminalPhase = (phase: RelayAgentAwarenessPhase) =>
  phase === "completed" || phase === "failed";

/**
 * Whether a thread moving from `previous` to `next` should buzz a phone. A
 * thread seen for the first time is a replay of old state, never a transition.
 */
export function shouldNotifyPhaseChange(
  previous: RelayAgentAwarenessPhase | undefined,
  next: RelayAgentAwarenessPhase,
): boolean {
  if (previous === undefined || previous === next) return false;
  if (isAttentionPhase(next)) return true;
  return isTerminalPhase(next) && !isTerminalPhase(previous);
}

/**
 * Whether this device wants a summary alert. A Director question has its own switch; a phone
 * build from before that switch gets them.
 */
export function summaryAllowed(
  preferences: RelayAgentAwarenessPreferences,
  event?: SummaryAlert["event"],
): boolean {
  if (!preferences.notificationsEnabled) return false;
  return event !== "director_ask" || preferences.notifyOnDirectorAsk !== false;
}

/**
 * Whether this device wants the event: its per-event switches first, then the
 * shared policy, so a short finished run stays silent below `minRunSeconds`
 * (60 when an older phone build does not send one). An unknown run length
 * counts as long.
 */
export function notificationAllowed(
  preferences: RelayAgentAwarenessPreferences,
  phase: RelayAgentAwarenessPhase,
  runDurationSeconds: number | null = null,
  /** For quiet hours; callers without a clock get none applied. */
  nowMs: number | null = null,
): boolean {
  if (!preferences.notificationsEnabled) return false;
  switch (phase) {
    case "waiting_for_approval":
      if (!preferences.notifyOnApproval) return false;
      break;
    case "waiting_for_input":
      if (!preferences.notifyOnInput) return false;
      break;
    case "completed":
      if (!preferences.notifyOnCompletion) return false;
      break;
    case "failed":
      if (!preferences.notifyOnFailure) return false;
      break;
    default:
      return false;
  }
  return decideThreadNotification({
    kind: phase,
    runDurationSeconds,
    ...(preferences.minRunSeconds === undefined
      ? {}
      : { minRunSeconds: preferences.minRunSeconds }),
    ...(nowMs === null ? {} : registeredQuietHoursAt(preferences.quietHours, nowMs)),
  }).notify;
}

const truncate = (value: string) => truncateAtWord(value, MAX_TEXT_LENGTH);

/**
 * The APNs body for one thread's state: the thread title, a subtitle naming
 * what happened (and the project when it adds anything), and the agent's own
 * words as the body. expo-notifications on iOS hands the app only the
 * top-level `body` object as notification data, so the keys a tap needs to open
 * the thread go there.
 */
export function apnsPayloadForState(state: RelayAgentActivityState, badge?: number) {
  return {
    aps: {
      // The app icon's number: every thread that needs the person, not just this one.
      ...(badge === undefined ? {} : { badge }),
      alert: {
        title: truncate(state.threadTitle),
        subtitle: truncate(
          notificationSubtitle(state.headline, state.projectTitle, state.threadTitle),
        ),
        body: truncate(state.detail ?? state.headline),
      },
      sound: "default",
      category: notificationCategoryForState(state),
      // Notification Center stacks alerts by thread.
      "thread-id": `${state.environmentId}/${state.threadId}`,
    },
    body: {
      environmentId: state.environmentId,
      threadId: state.threadId,
      deepLink: state.deepLink,
      phase: state.phase,
      ...(state.requestId === undefined ? {} : { requestId: state.requestId }),
    },
  };
}

/**
 * The phone's action set for an alert: an approval it can answer in place offers Approve and
 * Deny; any other waiting state offers Open and Reply; the rest offer Reply and Snooze.
 * Shared with the relay's APNs payload.
 */
function notificationCategoryForState(
  state: Pick<RelayAgentActivityState, "phase" | "requestId">,
): "codewrench-approval" | "codewrench-request" | "codewrench-session" {
  if (state.phase === "waiting_for_approval" && state.requestId !== undefined) {
    return "codewrench-approval";
  }
  return isAttentionPhase(state.phase) ? "codewrench-request" : "codewrench-session";
}

/** The APNs body for a summary alert. A tap opens `threadId` when it is set. */
export function apnsPayloadForSummary(
  environmentId: EnvironmentId,
  alert: SummaryAlert,
  badge?: number,
) {
  return {
    aps: {
      ...(badge === undefined ? {} : { badge }),
      alert: {
        title: truncate(alert.title),
        ...(alert.subtitle ? { subtitle: truncate(alert.subtitle) } : {}),
        body: truncate(alert.body),
      },
      sound: "default",
      category: "codewrench-session",
      "thread-id": `${environmentId}/agents`,
    },
    body: {
      environmentId,
      ...(alert.decisionKey ? { decisionKey: alert.decisionKey } : {}),
      ...(alert.threadId
        ? {
            threadId: alert.threadId,
            deepLink: buildAgentAwarenessDeepLink({ environmentId, threadId: alert.threadId }),
          }
        : {}),
    },
  };
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const agentTasks = yield* AgentTasks.AgentTasks;

  const apnsEnv = yield* ApnsEnvConfig.pipe(Effect.orElseSucceed(() => Option.none()));
  const credentials: ApnsCredentials | null = Option.isNone(apnsEnv)
    ? null
    : yield* fileSystem.readFileString(apnsEnv.value.keyFile).pipe(
        Effect.map((privateKeyPem) => ({
          teamId: apnsEnv.value.teamId,
          keyId: apnsEnv.value.keyId,
          privateKeyPem,
        })),
        Effect.catch((cause) =>
          Effect.logWarning("device push disabled; the APNs key file could not be read", {
            cause: String(cause),
          }).pipe(Effect.as(null)),
        ),
      );

  let providerToken: { readonly value: string; readonly issuedAtMs: number } | undefined;
  const currentProviderToken = (apns: ApnsCredentials, nowMs: number) => {
    if (!providerToken || nowMs - providerToken.issuedAtMs > PROVIDER_TOKEN_LIFETIME_MS) {
      providerToken = {
        value: makeApnsProviderToken(apns, Math.floor(nowMs / 1_000)),
        issuedAtMs: nowMs,
      };
    }
    return providerToken.value;
  };

  const listDevices = sql<{ readonly document: string }>`
    SELECT document FROM workbench_push_devices
  `.pipe(
    Effect.flatMap((rows) =>
      Effect.forEach(rows, (row) => decodeDevice(row.document).pipe(Effect.option)),
    ),
    Effect.map((devices) => devices.flatMap((device) => Option.toArray(device))),
  );

  const forget = (deviceId: string) =>
    sql`DELETE FROM workbench_push_devices WHERE device_id=${deviceId}`.pipe(Effect.asVoid);

  const register: DevicePush["Service"]["register"] = Effect.fn("DevicePush.register")(
    function* (input) {
      if (input.platform === "ios" && credentials === null) {
        return yield* new DevicePushError({ reason: "not_configured" });
      }
      if (input.platform === "android") {
        return yield* new DevicePushError({ reason: "not_configured" });
      }
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO workbench_push_devices (device_id, document, updated_at)
        VALUES (${input.deviceId}, ${encodeDevice(input)}, ${updatedAt})
        ON CONFLICT(device_id) DO UPDATE SET document=excluded.document, updated_at=excluded.updated_at
      `.pipe(Effect.mapError(storageFailure));
    },
  );

  const unregister: DevicePush["Service"]["unregister"] = (input) =>
    forget(input.deviceId).pipe(Effect.mapError(storageFailure));

  /** Sends one payload, built with the current badge, to the given phones. */
  const sendTo = Effect.fn("DevicePush.sendTo")(function* (
    apns: ApnsCredentials,
    targets: ReadonlyArray<DevicePushRegistration>,
    collapseId: string,
    payloadFor: (badge: number | undefined) => object,
  ) {
    if (targets.length === 0) return;
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    const jwt = currentProviderToken(apns, nowMs);
    // The icon shows how many items are in Needs you, the list phone and web show at the top.
    // A count that cannot be read leaves the icon as it is rather than failing the alert.
    const badge = yield* agentTasks.needsYouCount.pipe(Effect.orElseSucceed(() => undefined));
    const payload = payloadFor(badge);
    yield* Effect.forEach(
      targets,
      (device) =>
        Effect.tryPromise(() =>
          sendApnsAlert({
            environment: device.apsEnvironment,
            deviceToken: device.pushToken,
            topic: device.bundleId,
            providerToken: jwt,
            collapseId,
            payload,
          }),
        ).pipe(
          Effect.flatMap((result) => {
            if (result.ok) return Effect.void;
            const log = Effect.logWarning("device push was rejected", {
              deviceId: device.deviceId,
              status: result.status,
              reason: result.reason,
            });
            return isDeadApnsToken(result)
              ? log.pipe(Effect.andThen(forget(device.deviceId)))
              : log;
          }),
          Effect.catchCause((cause) =>
            Effect.logWarning("device push failed", {
              deviceId: device.deviceId,
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      { discard: true, concurrency: 4 },
    );
  });

  const deliver = Effect.fn("DevicePush.deliver")(function* (state: RelayAgentActivityState) {
    if (credentials === null) return;
    const devices = yield* listDevices;
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    const targets = devices.filter(
      (device) =>
        device.platform === "ios" &&
        !threadMutedOnDevice(device.preferences.mutedThreads, state) &&
        notificationAllowed(
          device.preferences,
          state.phase,
          state.runDurationSeconds ?? null,
          nowMs,
        ),
    );
    yield* sendTo(credentials, targets, state.threadId, (badge) =>
      apnsPayloadForState(state, badge),
    );
  });

  const sendSummary: DevicePush["Service"]["sendSummary"] = (alert, reachedByRelay) =>
    Effect.gen(function* () {
      if (credentials === null) return;
      const devices = yield* listDevices;
      const environmentId = yield* serverEnvironment.getEnvironmentId;
      // Both paths key a phone by the same per-install device id.
      const targets = devices.filter(
        (device) =>
          device.platform === "ios" &&
          summaryAllowed(device.preferences, alert.event) &&
          !reachedByRelay?.has(device.deviceId),
      );
      yield* sendTo(credentials, targets, alert.collapseId, (badge) =>
        apnsPayloadForSummary(environmentId, alert, badge),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("device push could not send a summary", { cause: Cause.pretty(cause) }),
      ),
    );

  const lastPhaseByThread = new Map<ThreadId, RelayAgentAwarenessPhase>();

  const readThreadProject = Effect.fn("DevicePush.readThreadProject")(function* (
    shell: OrchestrationV2ThreadShell,
  ) {
    const project = yield* projects.getShell(shell.projectId);
    if (Option.isNone(project)) return null;
    const projectIsScratch = yield* managedFolders.isScratchWorkspace(project.value.workspaceRoot);
    return { shell, project: project.value, projectIsScratch };
  });

  const projectState = (
    environmentId: EnvironmentId,
    thread: {
      readonly shell: OrchestrationV2ThreadShell;
      readonly project: Pick<Project, "title">;
      readonly projectIsScratch: boolean;
    },
    assistantText?: string | null,
  ) =>
    projectThreadAwarenessV2({
      environmentId,
      project: thread.project,
      thread: thread.shell,
      projectIsScratch: thread.projectIsScratch,
      ...(assistantText === undefined ? {} : { assistantText }),
    });

  const observeThread = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if (isDirectorWorkerThread(threadId) || isDirectorPlannerThread(threadId)) return;
      const shell = yield* threads.getThreadShell(threadId);
      // A missing projection is usually the projector mid-write; keep the baseline.
      if (shell === null) return;
      if (shell.archivedAt !== null) {
        lastPhaseByThread.delete(threadId);
        return;
      }
      const environmentId = yield* serverEnvironment.getEnvironmentId;
      // Phase depends solely on the thread shell; avoid hydrating the project
      // and checking scratch workspace paths on non-notifying transitions.
      const state = projectState(environmentId, {
        shell,
        project: { title: "" },
        projectIsScratch: false,
      });
      if (state === null) return;
      const previous = lastPhaseByThread.get(threadId);
      lastPhaseByThread.set(threadId, state.phase);
      if (!shouldNotifyPhaseChange(previous, state.phase)) return;
      // Settled and snoozed threads stay quiet unless they ask something.
      if (quietWhilePutAway(shell, state.phase, (yield* DateTime.now).epochMilliseconds)) {
        return;
      }
      // The morning brief sends its own alert when it finishes; do not announce its run twice.
      if (isTerminalPhase(state.phase) && shell.latestRunId !== null) {
        // A failed lookup sends the ordinary alert rather than none.
        const brief = yield* readBriefRun(threads, threadId, shell.latestRunId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (brief !== null) return;
      }
      const thread = yield* readThreadProject(shell);
      if (thread === null) return;
      // The shell carries a bounded excerpt of the agent's last message once the run settles.
      const notified = projectState(
        environmentId,
        thread,
        assistantTextFromLatestMessage(shell.latestVisibleMessage),
      );
      if (notified !== null) yield* deliver(notified);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("device push could not read a thread", {
          threadId,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const start: DevicePush["Service"]["start"] = Effect.fn("DevicePush.start")(function* () {
    if (credentials === null) {
      yield* Effect.logInfo("device push standby; no APNs credentials configured");
      return;
    }
    const worker = yield* makeAgentAwarenessPublishWorker(observeThread);
    // Seed the baseline directly from the active shell snapshot so work already running when
    // the server starts can still notify without N+1 per-thread reads or loading archived threads.
    const seed = Effect.gen(function* () {
      const [environmentId, snapshot, projectShells] = yield* Effect.all([
        serverEnvironment.getEnvironmentId,
        threads.getShellSnapshot({ location: "active" }),
        projects.listShells(),
      ]);
      const projectsById = new Map(projectShells.map((project) => [project.id, project]));
      const scratchByWorkspaceRoot = new Map<string, boolean>();
      for (const shell of snapshot.threads) {
        if (
          isDirectorWorkerThread(shell.id) ||
          isDirectorPlannerThread(shell.id) ||
          shell.archivedAt !== null
        )
          continue;
        const project = projectsById.get(shell.projectId);
        if (project === undefined) continue;
        let projectIsScratch = scratchByWorkspaceRoot.get(project.workspaceRoot);
        if (projectIsScratch === undefined) {
          projectIsScratch = yield* managedFolders.isScratchWorkspace(project.workspaceRoot);
          scratchByWorkspaceRoot.set(project.workspaceRoot, projectIsScratch);
        }
        const state = projectState(environmentId, { shell, project, projectIsScratch });
        if (state !== null && !lastPhaseByThread.has(shell.id)) {
          lastPhaseByThread.set(shell.id, state.phase);
        }
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("device push could not seed thread state", {
          cause: Cause.pretty(cause),
        }),
      ),
    );
    yield* forkParked(
      seed.pipe(
        Effect.andThen(
          Stream.runForEach(threads.streamDomainEvents, (event: OrchestrationV2DomainEvent) =>
            shouldPublishAgentAwarenessEvent(event) ? worker.enqueue(event.threadId) : Effect.void,
          ),
        ),
      ),
    );
    yield* Effect.logInfo("device push enabled");
  });

  return DevicePush.of({
    status: Effect.succeed({ ios: credentials !== null, android: false }),
    register,
    unregister,
    start,
    sendSummary,
  });
});

export const layer = Layer.effect(DevicePush, make);
