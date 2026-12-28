import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import {
  goalIdFromTaskId,
  isScheduledTaskWaitingForCapacity,
  type DirectorItem,
  type OrgModelGuide,
  type ScheduledTask,
  type ServerProvider,
} from "@t3tools/contracts";

import { AgentWorkspace } from "../agents/AgentWorkspace.ts";
import { writeFileStringAtomically } from "../atomicWrite.ts";
import { ServerConfig } from "../config.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import * as DirectorStore from "./DirectorStore.ts";
import * as ModelGuide from "./ModelGuide.ts";
import * as OpsAlert from "./OpsAlert.ts";

/**
 * Watches for two operational conditions and posts normal-severity Mission Control ops alerts
 * (never phone pushes, never one per poll):
 *
 * 1. Work parked for provider capacity for over two hours (scheduled tasks waiting on usage limits,
 *    department capacity, or unread usage readings, or queued Director board items held on
 *    `provider_limit`). Tracks first-seen time per item (retaining it across a single missed poll),
 *    emits counts only (never titles or private lane data), alerts when any new item key crosses
 *    two hours without repeating for already-alerted keys, and clears only after two consecutive
 *    empty polls.
 * 2. Account sign-in nearing expiry or failed for in-use accounts (explicit `autoPilotAccounts[id].use === true`
 *    or referenced by an active agent, enabled schedule, or `ModelGuide`):
 *    - Requires two consecutive polls in a row before alerting or clearing.
 *    - When the server exposes a readable sign-in expiry (`authExpiry.kind === "refresh"`, e.g.
 *      Codex managed accounts), alerts once when the expiry is within five days and clears once
 *      renewed. Short-lived auto-refreshing `kind === "session"` access tokens (e.g. Claude /
 *      Antigravity) are not sign-in expiries and do not trigger expiry warnings.
 *    - When an account's sign-in fails (`auth.status === "unauthenticated"`), alerts once on
 *      confirmed failed sign-in and clears only when the provider is present, enabled, in use, and
 *      authenticated outside the expiry warning window for two consecutive polls.
 *
 * Never reads or prints any token, email, or credential file; all sign-in status comes strictly
 * from `ProviderRegistry.getProviders`.
 */
export class DirectorOpsAlert extends Context.Service<
  DirectorOpsAlert,
  {
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    /** Polls once and sends ops alerts only on state changes. */
    readonly check: Effect.Effect<void>;
  }
>()("t3/director/DirectorOpsAlert") {}

const STATE_FILE = "director-ops-alerts.json";
const CHECK_EVERY = Duration.minutes(5);
const EMPTY_POLLS_TO_CLEAR = 2;
const SIGN_IN_POLLS_TO_CONFIRM = 2;
const CAPACITY_PARK_ALERT_MS = 2 * 60 * 60_000;
const SIGN_IN_EXPIRY_WARN_MS = 5 * 24 * 60 * 60_000;

const EASTERN_DATE_TIME = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

function formatEasternDateTime(ms: number): string {
  return EASTERN_DATE_TIME.format(ms);
}

export interface CapacityParkedItem {
  readonly kind: "schedule" | "board";
  readonly id: string;
  readonly untilIso: string | null;
}

const isPrivateLaneTask = (
  task: Pick<ScheduledTask, "id" | "threadId">,
  privateTaskIds: ReadonlySet<string>,
  privateThreadIds: ReadonlySet<string>,
): boolean => {
  if (privateTaskIds.has(task.id)) return true;
  if (isClaudeOnlyLane(goalIdFromTaskId(task.id))) return true;
  if (task.threadId !== null) {
    if (privateThreadIds.has(task.threadId)) return true;
    if (
      task.threadId.startsWith("agent:") &&
      isClaudeOnlyLane(task.threadId.slice("agent:".length))
    )
      return true;
  }
  return false;
};

const isCapacityParkedTask = (
  task: ScheduledTask,
  privateTaskIds: ReadonlySet<string> = new Set(),
  privateThreadIds: ReadonlySet<string> = new Set(),
): boolean =>
  task.enabled &&
  !isPrivateLaneTask(task, privateTaskIds, privateThreadIds) &&
  isScheduledTaskWaitingForCapacity(task);

const isCapacityParkedBoardItem = (
  item: Pick<DirectorItem, "state" | "holdReason" | "laneAgentId" | "requestedByAgentId">,
): boolean =>
  item.state === "queued" &&
  item.holdReason === "provider_limit" &&
  !isClaudeOnlyLane(item.laneAgentId) &&
  !isClaudeOnlyLane(item.requestedByAgentId);

export type SignInIssue =
  | {
      readonly kind: "expiring";
      readonly instanceId: string;
      readonly label: string;
      readonly expiresAt: string;
      readonly expiresMs: number;
    }
  | {
      readonly kind: "signed_out";
      readonly instanceId: string;
      readonly label: string;
    };

const providerDisplayLabel = (
  provider: Pick<ServerProvider, "instanceId" | "displayName">,
): string => provider.displayName?.trim() || provider.instanceId;

const addGuidePickInstanceId = (
  pick: { readonly instanceId: string } | null | undefined,
  target: Set<string>,
): void => {
  if (pick?.instanceId) target.add(pick.instanceId);
};

const addGuideJobInstanceIds = (
  job: OrgModelGuide["jobs"][keyof OrgModelGuide["jobs"]] | undefined,
  target: Set<string>,
): void => {
  if (!job) return;
  addGuidePickInstanceId(job, target);
  if (Array.isArray(job.fallback)) {
    for (const pick of job.fallback) addGuidePickInstanceId(pick, target);
  } else if (job.fallback && "instanceId" in job.fallback) {
    addGuidePickInstanceId(job.fallback, target);
  }
  for (const pick of job.fallbacks ?? []) addGuidePickInstanceId(pick, target);
};

const collectGuideInstanceIds = (guide: OrgModelGuide | null, target: Set<string>): void => {
  if (!guide) return;
  for (const job of Object.values(guide.jobs)) addGuideJobInstanceIds(job, target);
  if (guide.boardJobs) {
    for (const job of Object.values(guide.boardJobs)) addGuideJobInstanceIds(job, target);
  }
  if (guide.wakeFallbacks) {
    for (const picks of Object.values(guide.wakeFallbacks)) {
      for (const pick of picks ?? []) addGuidePickInstanceId(pick, target);
    }
  }
  addGuidePickInstanceId(guide.auditorStandIn, target);
};

/**
 * Classifies an in-use, enabled, installed provider's sign-in state purely from server status.
 * Only `authExpiry.kind === "refresh"` represents a readable sign-in expiry; `kind === "session"`
 * is a short-lived auto-refreshing access token and is covered by `signed_out` if sign-in fails.
 */
const classifyProviderSignIn = (
  provider: Pick<
    ServerProvider,
    "instanceId" | "displayName" | "enabled" | "installed" | "auth" | "authExpiry"
  >,
  now: number,
): SignInIssue | null => {
  if (!provider.installed || !provider.enabled) return null;
  const label = providerDisplayLabel(provider);
  if (provider.auth.status === "unauthenticated") {
    return { kind: "signed_out", instanceId: provider.instanceId, label };
  }
  if (provider.auth.status === "authenticated" && provider.authExpiry?.kind === "refresh") {
    const expiresMs = Date.parse(provider.authExpiry.expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs - now <= SIGN_IN_EXPIRY_WARN_MS) {
      return {
        kind: "expiring",
        instanceId: provider.instanceId,
        label,
        expiresAt: provider.authExpiry.expiresAt,
        expiresMs,
      };
    }
  }
  return null;
};

const SignInStateEntry = Schema.Struct({
  kind: Schema.Literals(["expiring", "signed_out"]),
  label: Schema.String,
  expiresAt: Schema.optional(Schema.NullOr(Schema.String)),
  alertedAt: Schema.Number,
  healthyPolls: Schema.optional(Schema.Number),
});
type SignInStateEntry = typeof SignInStateEntry.Type;

const SignInPendingEntry = Schema.Struct({
  kind: Schema.Literals(["expiring", "signed_out"]),
  polls: Schema.Number,
});
type SignInPendingEntry = typeof SignInPendingEntry.Type;

const SavedStateSchema = Schema.Struct({
  version: Schema.Literal(1),
  capacityPark: Schema.Struct({
    parkedSince: Schema.NullOr(Schema.Number),
    alerted: Schema.Boolean,
    items: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
    itemMisses: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
    alertedItems: Schema.optional(Schema.Array(Schema.String)),
    emptyPolls: Schema.optional(Schema.Number),
  }),
  signIn: Schema.Record(Schema.String, SignInStateEntry),
  signInPending: Schema.optional(Schema.Record(Schema.String, SignInPendingEntry)),
});
type SavedState = typeof SavedStateSchema.Type;

const SavedStateJson = Schema.fromJsonString(SavedStateSchema);
const decodeSavedState = Schema.decodeUnknownEffect(SavedStateJson);
const encodeSavedState = Schema.encodeEffect(SavedStateJson);

const EMPTY_STATE: SavedState = {
  version: 1,
  capacityPark: {
    parkedSince: null,
    alerted: false,
    items: {},
    itemMisses: {},
    alertedItems: [],
    emptyPolls: 0,
  },
  signIn: {},
  signInPending: {},
};

const formatDurationHours = (ms: number): string => {
  const totalMinutes = Math.max(1, Math.floor(ms / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
};

const formatRemainingWindow = (remainingMs: number): string => {
  if (remainingMs <= 0) return "already expired";
  const hours = Math.ceil(remainingMs / 3_600_000);
  if (hours < 48) return `in ${hours}h`;
  const days = Math.ceil(remainingMs / (24 * 3_600_000));
  return `in ${days} days`;
};

const formatCounts = (schedules: number, boardItems: number): string => {
  const parts: string[] = [];
  if (schedules > 0) parts.push(`${schedules} ${schedules === 1 ? "schedule" : "schedules"}`);
  if (boardItems > 0)
    parts.push(`${boardItems} ${boardItems === 1 ? "board item" : "board items"}`);
  return parts.join(" and ");
};

const capacityParkBody = (
  items: ReadonlyArray<CapacityParkedItem>,
  longestSince: number,
  now: number,
): string => {
  const schedules = items.filter((item) => item.kind === "schedule").length;
  const boardItems = items.length - schedules;
  const counts = formatCounts(schedules, boardItems);
  const verb = items.length === 1 ? "has" : "have";
  const knownUntil = items
    .map((item) => (item.untilIso ? Date.parse(item.untilIso) : NaN))
    .filter((ms) => Number.isFinite(ms) && ms > now)
    .sort((a, b) => a - b);
  const untilSuffix =
    knownUntil[0] !== undefined
      ? ` Earliest known capacity reset: ${formatEasternDateTime(knownUntil[0])}.`
      : "";
  return `Capacity park active: ${counts} ${verb} been parked for capacity (longest ${formatDurationHours(now - longestSince)}, since ${formatEasternDateTime(longestSince)}).${untilSuffix}`;
};

const recordsEqual = (
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): boolean => {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
};

const stringArraysEqual = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const make = Effect.gen(function* () {
  const opsAlert = yield* OpsAlert.OpsAlert;
  const tasksService = yield* Effect.serviceOption(ScheduledTaskService);
  const directorStore = yield* Effect.serviceOption(DirectorStore.DirectorStore);
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry);
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const agents = yield* Effect.serviceOption(AgentWorkspace);
  const modelGuide = yield* Effect.serviceOption(ModelGuide.ModelGuide);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig;
  const filePath = path.join(stateDir, STATE_FILE);
  const lock = yield* Semaphore.make(1);

  let saved: SavedState | undefined;
  let pendingWrite = false;

  const readState = fileSystem.readFileString(filePath).pipe(
    Effect.flatMap(decodeSavedState),
    Effect.orElseSucceed(() => EMPTY_STATE),
  );

  const writeState = (state: SavedState): Effect.Effect<boolean> =>
    encodeSavedState(state).pipe(
      Effect.flatMap((json) =>
        writeFileStringAtomically({
          filePath,
          contents: `${json}\n`,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      ),
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not save director ops alert state.", {
          filePath,
          error: error.message,
        }).pipe(Effect.as(false)),
      ),
    );

  const checkOnce = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const current = saved ?? (yield* readState);

    let nextCapacityPark = current.capacityPark;
    const nextSignIn: Record<string, SignInStateEntry> = { ...current.signIn };
    const nextSignInPending: Record<string, SignInPendingEntry> = {
      ...current.signInPending,
    };
    let dirty = false;

    const team = Option.isSome(agents)
      ? yield* agents.value.list.pipe(Effect.orElseSucceed(() => []))
      : [];
    const privateTaskIds = new Set<string>();
    const privateThreadIds = new Set<string>();
    for (const agent of team) {
      if (!isClaudeOnlyLane(agent.profile.id)) continue;
      if (agent.primaryThreadId) privateThreadIds.add(agent.primaryThreadId);
      for (const threadId of agent.threadIds ?? []) privateThreadIds.add(threadId);
      for (const goal of agent.goals ?? []) {
        if (goal.scheduledTaskId) privateTaskIds.add(goal.scheduledTaskId);
      }
    }

    // 1. Capacity park (>2h alert per item + clear only after two consecutive empty polls)
    const parkedItems: CapacityParkedItem[] = [];
    let enabledTasks: ReadonlyArray<ScheduledTask> = [];
    let anySourceConfigured = false;
    let tasksReadable = true;
    let boardReadable = true;

    if (Option.isSome(tasksService)) {
      anySourceConfigured = true;
      const privateFromService = yield* Effect.suspend(
        () => tasksService.value.privateResponsibilities,
      ).pipe(Effect.catchCause(() => Effect.succeed(new Set<string>())));
      for (const taskId of privateFromService) privateTaskIds.add(taskId);

      const tasksResult = yield* Effect.result(tasksService.value.list());
      if (tasksResult._tag === "Success") {
        enabledTasks = tasksResult.success.tasks.filter((task) => task.enabled);
        for (const task of tasksResult.success.tasks) {
          if (!isCapacityParkedTask(task, privateTaskIds, privateThreadIds)) continue;
          parkedItems.push({
            kind: "schedule",
            id: task.id,
            untilIso: task.execution?.nextEligibleAt ?? null,
          });
        }
      } else {
        tasksReadable = false;
      }
    }

    if (Option.isSome(directorStore)) {
      anySourceConfigured = true;
      const boardResult = yield* Effect.result(directorStore.value.board);
      if (boardResult._tag === "Success") {
        for (const item of boardResult.success.items) {
          if (!isCapacityParkedBoardItem(item)) continue;
          parkedItems.push({
            kind: "board",
            id: item.id,
            untilIso: item.nextAttemptAt ?? null,
          });
        }
      } else {
        boardReadable = false;
      }
    }

    const allSourcesReadable = tasksReadable && boardReadable;

    if (anySourceConfigured) {
      const prevItems = nextCapacityPark.items ?? {};
      const prevMisses = nextCapacityPark.itemMisses ?? {};
      const prevAlertedItems =
        nextCapacityPark.alertedItems !== undefined
          ? nextCapacityPark.alertedItems
          : nextCapacityPark.alerted
            ? Object.keys(prevItems).filter(
                (key) => now - prevItems[key]! >= CAPACITY_PARK_ALERT_MS,
              )
            : [];
      const prevEmptyPolls = nextCapacityPark.emptyPolls ?? 0;

      if (parkedItems.length > 0) {
        const currentKeys = new Set(parkedItems.map((item) => `${item.kind}:${item.id}`));
        const nextItems: Record<string, number> = {};
        const nextMisses: Record<string, number> = {};

        for (const item of parkedItems) {
          const key = `${item.kind}:${item.id}`;
          nextItems[key] = prevItems[key] ?? now;
        }
        // Preserve a previously tracked item's first-seen time across a single missing poll,
        // and drop it only after EMPTY_POLLS_TO_CLEAR (2) consecutive misses from a readable source.
        for (const [key, firstSeen] of Object.entries(prevItems)) {
          if (currentKeys.has(key)) continue;
          const sourceReadable = key.startsWith("schedule:") ? tasksReadable : boardReadable;
          if (!sourceReadable) {
            nextItems[key] = firstSeen;
            const priorMiss = prevMisses[key];
            if (priorMiss !== undefined && priorMiss > 0) nextMisses[key] = priorMiss;
            continue;
          }
          const misses = (prevMisses[key] ?? 0) + 1;
          if (misses < EMPTY_POLLS_TO_CLEAR) {
            nextItems[key] = firstSeen;
            nextMisses[key] = misses;
          }
        }

        const retainedAlerted = prevAlertedItems.filter((key) => key in nextItems);
        const alertedSet = new Set(retainedAlerted);
        const oldestFirstSeen = Math.min(...Object.values(nextItems));
        const overThreshold = parkedItems.filter((item) => {
          const firstSeen = nextItems[`${item.kind}:${item.id}`]!;
          return now - firstSeen >= CAPACITY_PARK_ALERT_MS;
        });
        const newlyOverThreshold = overThreshold.filter(
          (item) => !alertedSet.has(`${item.kind}:${item.id}`),
        );

        let alerted = nextCapacityPark.alerted;
        let nextAlertedItems = retainedAlerted;
        if (newlyOverThreshold.length > 0) {
          const longestSince = Math.min(
            ...overThreshold.map((item) => nextItems[`${item.kind}:${item.id}`]!),
          );
          const newKeys = newlyOverThreshold.map((item) => `${item.kind}:${item.id}`).sort();
          const outcome = yield* opsAlert.send({
            key: `capacity-park:${newKeys.map((key) => `${key}@${nextItems[key]}`).join(",")}`,
            title: "Work parked for capacity over 2 hours",
            body: capacityParkBody(parkedItems, longestSince, now),
            severity: "normal",
          });
          if (outcome === "sent") {
            alerted = true;
            const merged = new Set(retainedAlerted);
            for (const item of overThreshold) {
              merged.add(`${item.kind}:${item.id}`);
            }
            nextAlertedItems = [...merged].sort();
          }
        }

        const itemsChanged = !recordsEqual(prevItems, nextItems);
        const missesChanged = !recordsEqual(prevMisses, nextMisses);
        const alertedItemsChanged = !stringArraysEqual(
          nextCapacityPark.alertedItems ?? [],
          nextAlertedItems,
        );
        if (
          itemsChanged ||
          missesChanged ||
          alertedItemsChanged ||
          nextCapacityPark.parkedSince !== oldestFirstSeen ||
          nextCapacityPark.alerted !== alerted ||
          prevEmptyPolls !== 0
        ) {
          nextCapacityPark = {
            parkedSince: oldestFirstSeen,
            alerted,
            items: nextItems,
            itemMisses: nextMisses,
            alertedItems: nextAlertedItems,
            emptyPolls: 0,
          };
          dirty = true;
        }
      } else if (allSourcesReadable) {
        const hasTrackedPark =
          nextCapacityPark.parkedSince !== null ||
          nextCapacityPark.alerted ||
          Object.keys(prevItems).length > 0 ||
          prevEmptyPolls > 0;
        if (hasTrackedPark) {
          const nextEmptyPolls = Math.min(prevEmptyPolls + 1, EMPTY_POLLS_TO_CLEAR);
          const nextItems: Record<string, number> = {};
          const nextMisses: Record<string, number> = {};
          for (const [key, firstSeen] of Object.entries(prevItems)) {
            const misses = (prevMisses[key] ?? 0) + 1;
            if (misses < EMPTY_POLLS_TO_CLEAR) {
              nextItems[key] = firstSeen;
              nextMisses[key] = misses;
            }
          }
          const retainedAlerted = prevAlertedItems.filter((key) => key in nextItems);

          if (nextEmptyPolls >= EMPTY_POLLS_TO_CLEAR) {
            if (nextCapacityPark.alerted) {
              const outcome = yield* opsAlert.send({
                key: `capacity-clear:${nextCapacityPark.parkedSince ?? now}`,
                title: "Cleared: capacity park resolved",
                body: "No scheduled tasks or board items are currently parked for provider capacity.",
                severity: "normal",
              });
              if (outcome === "sent" || outcome === "given_up") {
                nextCapacityPark = EMPTY_STATE.capacityPark;
                dirty = true;
              } else if (
                prevEmptyPolls !== nextEmptyPolls ||
                !recordsEqual(prevItems, nextItems) ||
                !recordsEqual(prevMisses, nextMisses) ||
                !stringArraysEqual(nextCapacityPark.alertedItems ?? [], retainedAlerted)
              ) {
                nextCapacityPark = {
                  ...nextCapacityPark,
                  items: nextItems,
                  itemMisses: nextMisses,
                  alertedItems: retainedAlerted,
                  emptyPolls: nextEmptyPolls,
                };
                dirty = true;
              }
            } else {
              nextCapacityPark = EMPTY_STATE.capacityPark;
              dirty = true;
            }
          } else {
            nextCapacityPark = {
              ...nextCapacityPark,
              items: nextItems,
              itemMisses: nextMisses,
              alertedItems: retainedAlerted,
              emptyPolls: nextEmptyPolls,
            };
            dirty = true;
          }
        }
      }
    }

    // 2. Account sign-in expiring (<= 5d refresh expiry) or failed (unauthenticated)
    //    Requires two consecutive polls in a row before alerting or clearing.
    if (Option.isSome(providerRegistry)) {
      const providersResult = yield* Effect.result(providerRegistry.value.getProviders);
      if (providersResult._tag === "Success") {
        const autoPilotAccounts = Option.isSome(serverSettings)
          ? (yield* serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => null)))
              ?.autoPilotAccounts
          : undefined;
        const guide = Option.isSome(modelGuide)
          ? yield* modelGuide.value.current.pipe(Effect.orElseSucceed(() => null))
          : null;

        const referencedInstances = new Set<string>();
        for (const agent of team) {
          if (agent.archivedAt) continue;
          const instanceId = agent.profile.modelSelection?.instanceId;
          if (instanceId) referencedInstances.add(instanceId);
        }
        for (const task of enabledTasks) {
          if (task.modelSelection.instanceId) {
            referencedInstances.add(task.modelSelection.instanceId);
          }
        }
        collectGuideInstanceIds(guide, referencedInstances);

        const activeIssues = new Map<string, SignInIssue>();
        const healthyInUse = new Map<string, string>();
        for (const provider of providersResult.success) {
          if (!provider.installed || !provider.enabled) continue;
          const inUse =
            autoPilotAccounts?.[provider.instanceId]?.use === true ||
            referencedInstances.has(provider.instanceId);
          if (!inUse) continue;
          const issue = classifyProviderSignIn(provider, now);
          if (issue !== null) {
            activeIssues.set(provider.instanceId, issue);
          } else if (provider.auth.status === "authenticated") {
            healthyInUse.set(provider.instanceId, providerDisplayLabel(provider));
          }
        }

        // Drop pending confirmation streaks for accounts that no longer show an issue.
        for (const instanceId of Object.keys(nextSignInPending)) {
          if (!activeIssues.has(instanceId)) {
            delete nextSignInPending[instanceId];
            dirty = true;
          }
        }

        // Send alerts for new or escalated issues once confirmed on two consecutive polls.
        for (const [instanceId, issue] of activeIssues) {
          const prev = nextSignIn[instanceId];
          const sameCondition =
            prev !== undefined &&
            prev.kind === issue.kind &&
            (issue.kind !== "expiring" || prev.expiresAt === issue.expiresAt);
          if (sameCondition) {
            if ((prev.healthyPolls ?? 0) !== 0) {
              nextSignIn[instanceId] = { ...prev, healthyPolls: 0 };
              dirty = true;
            }
            if (nextSignInPending[instanceId] !== undefined) {
              delete nextSignInPending[instanceId];
              dirty = true;
            }
            continue;
          }

          if (prev !== undefined && (prev.healthyPolls ?? 0) !== 0) {
            nextSignIn[instanceId] = { ...prev, healthyPolls: 0 };
            dirty = true;
          }

          const priorPending = nextSignInPending[instanceId];
          const polls =
            priorPending?.kind === issue.kind
              ? Math.min(priorPending.polls + 1, SIGN_IN_POLLS_TO_CONFIRM)
              : 1;
          if (polls < SIGN_IN_POLLS_TO_CONFIRM) {
            if (priorPending?.kind !== issue.kind || priorPending.polls !== polls) {
              nextSignInPending[instanceId] = { kind: issue.kind, polls };
              dirty = true;
            }
            continue;
          }

          const message: OpsAlert.OpsAlertMessage =
            issue.kind === "expiring"
              ? {
                  key: `sign-in:${issue.instanceId}:expiring:${issue.expiresAt}`,
                  title: `Account sign-in expiring soon: ${issue.label}`,
                  body: `Account sign-in expiring soon: ${issue.label} expires ${formatRemainingWindow(issue.expiresMs - now)} (${formatEasternDateTime(issue.expiresMs)}). Re-authenticate before expiry to avoid agent interruptions.`,
                  severity: "normal",
                }
              : {
                  key: `sign-in:${issue.instanceId}:signed_out`,
                  title: `Account sign-in failed: ${issue.label}`,
                  body: `Account sign-in failed: ${issue.label} is unauthenticated. Re-authenticate in CodeWrench settings to restore capacity.`,
                  severity: "normal",
                };
          const outcome = yield* opsAlert.send(message);
          if (outcome === "sent") {
            nextSignIn[instanceId] = {
              kind: issue.kind,
              label: issue.label,
              expiresAt: issue.kind === "expiring" ? issue.expiresAt : null,
              alertedAt: now,
              healthyPolls: 0,
            };
            delete nextSignInPending[instanceId];
            dirty = true;
          } else if (priorPending?.kind !== issue.kind || priorPending.polls !== polls) {
            nextSignInPending[instanceId] = { kind: issue.kind, polls };
            dirty = true;
          }
        }

        // Send one clear only when a previously alerted account is confirmed healthy and in use
        // for two consecutive polls. Unknown auth, disabled, or removed accounts stay recorded
        // quietly (and reset any partial healthy streak).
        for (const [instanceId, entry] of Object.entries(nextSignIn)) {
          if (activeIssues.has(instanceId)) continue;
          const healthyLabel = healthyInUse.get(instanceId);
          if (healthyLabel === undefined) {
            if ((entry.healthyPolls ?? 0) !== 0) {
              nextSignIn[instanceId] = { ...entry, healthyPolls: 0 };
              dirty = true;
            }
            continue;
          }
          const nextHealthyPolls = Math.min(
            (entry.healthyPolls ?? 0) + 1,
            SIGN_IN_POLLS_TO_CONFIRM,
          );
          if (nextHealthyPolls < SIGN_IN_POLLS_TO_CONFIRM) {
            if ((entry.healthyPolls ?? 0) !== nextHealthyPolls) {
              nextSignIn[instanceId] = { ...entry, healthyPolls: nextHealthyPolls };
              dirty = true;
            }
            continue;
          }
          const outcome = yield* opsAlert.send({
            key: `sign-in:${instanceId}:restored:${entry.alertedAt}`,
            title: `Cleared: account sign-in restored (${healthyLabel})`,
            body: `Account sign-in restored: ${healthyLabel} is healthy and authenticated again.`,
            severity: "normal",
          });
          if (outcome === "sent" || outcome === "given_up") {
            delete nextSignIn[instanceId];
            dirty = true;
          } else if ((entry.healthyPolls ?? 0) !== nextHealthyPolls) {
            nextSignIn[instanceId] = { ...entry, healthyPolls: nextHealthyPolls };
            dirty = true;
          }
        }
      }
    }

    const nextState: SavedState = {
      version: 1,
      capacityPark: nextCapacityPark,
      signIn: nextSignIn,
      signInPending: nextSignInPending,
    };
    saved = nextState;
    if (dirty || pendingWrite) {
      pendingWrite = !(yield* writeState(nextState));
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Director ops alert check failed.", { cause: Cause.pretty(cause) }),
    ),
  );

  const check = lock.withPermits(1)(checkOnce);

  const start = forkParked(
    Effect.repeat(check, Schedule.spaced(CHECK_EVERY)).pipe(Effect.asVoid),
  ).pipe(Effect.asVoid);

  return { start, check };
});

export const layer = Layer.effect(DirectorOpsAlert, make);
