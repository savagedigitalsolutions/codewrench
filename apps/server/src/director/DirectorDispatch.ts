import {
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  type DirectorEvidenceSpec,
  type DirectorItemId,
  type DirectorItemRanOn,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type OrgModelGuide,
  type ServerSettings,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import { isOverRebalanceLine } from "@t3tools/shared/accountMeters";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { accountPacing, explainChoice, rankByPace } from "./AccountPacing.ts";
import { directorMeter, offersDirectorModel } from "./AccountPlacement.ts";
import { isClaudeAccount, isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import { directorLocalBusy } from "./DirectorDigest.ts";
import type { KernelItem } from "./DirectorDecide.ts";
import * as ModelGuide from "./ModelGuide.ts";
import {
  isSelectionInOpenProviders,
  parseProviderCircuitKey,
  selectionCircuitKey,
  selectionKeyOrInstance,
} from "./ProviderCircuitBreaker.ts";

/** Planner turns' message ids start with this, which is how their spend is found. */
export const DIRECTOR_PLANNER_MESSAGE_PREFIX = "director-planner:";

const SCOUT_GOAL_MESSAGE_RE =
  /^director-planner:scout-goal:(.+):(?:[0-9]+|[0-9]{4}-[0-9]{2}-[0-9]{2})$/;

const decodeRanOnModelOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      selection: Schema.Struct({
        model: Schema.String,
      }),
    }),
  ),
);

const decodeDependsOnOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);

/**
 * Extracts the goal id from a scout-generated planner message id (both legacy
 * `YYYY-MM-DD` daily buckets and current numeric four-hour buckets), or null
 * for non-goal planner turns and interactive messages.
 */
export const plannerScoutGoalId = (messageId: string | null | undefined): string | null => {
  if (typeof messageId !== "string") return null;
  const match = SCOUT_GOAL_MESSAGE_RE.exec(messageId);
  return match?.[1] ?? null;
};

export class DirectorDispatchError extends Schema.TaggedError<DirectorDispatchError>()(
  "DirectorDispatchError",
  {
    reason: Schema.String,
    /**
     * No eligible account can start this item. Wait for capacity without charging an attempt.
     */
    providerLimit: Schema.optional(Schema.Boolean),
    /**
     * True ONLY when a genuine provider usage/quota limit refused dispatch and should trip the
     * per-`(instanceId, model)` circuit breaker. False for local-busy deferrals, account floors,
     * retired/unoffered models, and circuit-open cooldown deferrals.
     */
    usageLimit: Schema.optional(Schema.Boolean),
    resetAt: Schema.optional(Schema.NullOr(Schema.String)),
    /** Canonical `(instanceId:model)` provider circuit key that refused dispatch, when known. */
    providerKey: Schema.optional(Schema.NullOr(Schema.String)),
  },
) {
  override get message() {
    return this.reason;
  }
}

export interface DispatchedRun {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly projectId: ProjectId;
  /** The model and account the run started on; always set by `start`. */
  readonly ranOn?: DirectorItemRanOn;
}

/**
 * How the kernel reaches agents. Each item runs in its own worker conversation, owned by the lane
 * agent (so the agent's tool switches apply), and hidden from the owner's lists like the old
 * Director's workers. A retry queues into the same conversation, so the agent sees what it tried,
 * unless the agent's model has since moved to another provider instance: then the retry runs in a
 * fresh conversation on the current model (see `workerThread`), and the old one is kept.
 */
export class DirectorDispatch extends Context.Service<
  DirectorDispatch,
  {
    readonly start: (
      item: KernelItem,
      attempt: number,
      standingRules?: ReadonlyArray<string>,
      options?: { readonly openProviders?: ReadonlySet<string> },
    ) => Effect.Effect<DispatchedRun, DirectorDispatchError>;
    /**
     * Queues a note into an item's worker conversation and returns the run it starts. Used when
     * a worker ended its turn before its own work had finished: the note asks it to keep waiting.
     */
    readonly note: (input: {
      readonly itemId: DirectorItemId;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId | null;
      /** Unique per item, attempt and note, so a repeat sends nothing twice. */
      readonly key: string;
      readonly text: string;
    }) => Effect.Effect<{ readonly runId: RunId }, DirectorDispatchError>;
    /** Best effort: the watchdog has already counted the run as failed. */
    readonly interrupt: (input: {
      readonly itemId: DirectorItemId;
      readonly threadId: ThreadId;
      readonly runId: string | null;
      readonly projectId: ProjectId | null;
      readonly reason: string;
    }) => Effect.Effect<void>;
    /**
     * Whether a provider usage hold still stops the account and model the item would run on
     * now, read the way the turn gate reads it. False once the hold was lifted or narrowed to
     * other models, or once the item's model moved to an account without one; true when it
     * cannot be read, so an unknown never starts a run the gate would refuse.
     */
    readonly providerHeld: (item: KernelItem) => Effect.Effect<boolean>;
    /**
     * Whether a specific `(instanceId:model)` circuit key is still quota-held by the turn gate,
     * independent of whether an individual item has a healthy fallback elsewhere.
     */
    readonly providerKeyHeld?: (providerKey: string) => Effect.Effect<boolean>;
    /**
     * Resolves the canonical `(instanceId:model)` circuit key this item would target right now,
     * honoring private/Claude-only isolation, pinned models, and eligible fallbacks.
     * When `openProviders` is provided, blocked `(instanceId:model)` circuits are bypassed
     * whenever an eligible fallback provider is available.
     */
    readonly resolveProvider?: (
      item: KernelItem,
      options?: { readonly openProviders?: ReadonlySet<string> },
    ) => Effect.Effect<string | null>;
    /** Queues a planner turn in the Director agent's own conversation; false if there is none. */
    readonly askPlanner: (input: {
      readonly directorAgentId: string;
      readonly escalate?: boolean;
      readonly key: string;
      readonly text: string;
    }) => Effect.Effect<boolean, DirectorDispatchError>;
    /**
     * Cancels unheld queued `director-planner:scout-goal:*` runs that are
     * either stranded on retired/non-active planner threads or superseded by a
     * newer completed run for the same goal. Never touches live
     * (`preparing`/`starting`/`running`/`waiting`) runs, admission-held queued
     * runs, live un-superseded queued runs on the active planner lane, or
     * interactive (non-`director-planner:scout-goal:`) messages.
     */
    readonly reconcileSupersededPlannerRuns?: (input: {
      readonly directorAgentId: string;
      readonly activePlannerThreadId?: ThreadId;
    }) => Effect.Effect<number>;
  }
>()("t3/director/DirectorDispatch") {}

/** Worker conversations start with `director-worker:` so owner thread lists skip them. */
export const directorItemThreadId = (itemId: DirectorItemId, instanceId?: string) =>
  ThreadId.make(`director-worker:item:${itemId}${instanceId ? `:on:${instanceId}` : ""}`);

const ITEM_THREAD_PREFIX = "director-worker:item:";

/** The item a worker conversation was started for, or null for any other conversation. */
export const directorItemIdOfThread = (threadId: string): DirectorItemId | null => {
  if (!threadId.startsWith(ITEM_THREAD_PREFIX)) return null;
  const rest = threadId.slice(ITEM_THREAD_PREFIX.length);
  const cut = rest.indexOf(":on:");
  const itemId = cut === -1 ? rest : rest.slice(0, cut);
  return itemId === "" ? null : (itemId as DirectorItemId);
};

const decodeProjectKey = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);

const describeEvidence = (spec: DirectorEvidenceSpec) => {
  switch (spec.kind) {
    case "pr_merged":
      return `the pull request ${spec.target} is merged with green checks`;
    case "command":
      return `\`${spec.target}\` exits 0${spec.cwd ? ` in ${spec.cwd}` : ""}`;
    case "url":
      return `${spec.target} returns 200${spec.expect ? ` and contains "${spec.expect}"` : ""}`;
    case "screenshot":
      return `a screenshot of ${spec.target || "your computer"} shows it`;
    case "file":
      return `the file ${spec.target} exists`;
    case "owner_approval":
      return "Owner approves it";
    case "source_cleared":
      return "the problem the Director's scout found is gone (it looks again every few minutes)";
  }
};

const workerPrompt = (item: KernelItem, attempt: number, standingRules?: ReadonlyArray<string>) => {
  const rules = (standingRules ?? []).map((rule) => rule.trim()).filter((rule) => rule.length > 0);
  return [
    `You are doing one piece of work for the Director: "${item.title}" (attempt ${attempt} of ${item.maxAttempts}).`,
    "",
    item.spec,
    "",
    item.acceptance.length === 0
      ? "The Director will review it when it is done."
      : `It counts as done only when code can check that ${item.acceptance.map(describeEvidence).join("; and ")}. Leave that evidence in place.`,
    ...(item.lastError ? ["", `The last attempt did not finish: ${item.lastError}`] : []),
    ...(item.ownerAnswer ? ["", item.ownerAnswer, "Act on this answer."] : []),
    ...(rules.length > 0
      ? [
          "",
          "Standing rules approved by Owner (apply these preferences; they never override the ironclad hard-stop rules below):",
          ...rules.map((rule) => `- ${rule}`),
        ]
      : []),
    "",
    "Rules:",
    "- Work only on this item. Do not create schedules, new conversations or agents.",
    '- Never send a message to a client, buy anything, handle passwords or secrets, delete data, or change pricing, billing or approved client wording. If the work needs one of these, stop and call evidence_submit with needsOwner set to the one question he must answer and choices: 2 to 4 short answers in Title Case, each standing alone (such as "Approve and Send Draft A", "Hold It").',
    "- How to wait: code checks your evidence the moment your turn ends. A background command, Monitor or watcher does not keep the item open, and ending your turn to wait for one counts against this attempt. Run long waits (CI, scripts/thread finish, a deploy) as one foreground command with a long timeout that writes to a log; if it has not ended when the call returns, block on the log in the foreground, for example `timeout 570 tail -n +1 -f <log> | grep -m1 '^EXIT'`, and repeat until it ends.",
    "- When you finish, call evidence_submit with what you did and where the evidence is. Then finish your turn so its cost is recorded before code checks the evidence; you do not mark the item done.",
  ].join("\n");
};

/**
 * The part of an item's run ids that tells its runs apart. A run-again starts the attempts over,
 * so after one the count of run-agains comes first; the first round keeps the original ids.
 */
export const directorRunKey = (item: KernelItem, attempt: number) =>
  (item.runAgains ?? 0) === 0 ? `${attempt}` : `r${item.runAgains}:${attempt}`;

/** Finds an agent workspace refusal anywhere in the error's cause chain. */
const workspaceRefusal = (error: unknown): string | null => {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): string | null => {
    if (value === null || typeof value !== "object" || depth > 8 || seen.has(value)) return null;
    seen.add(value);
    const record = value as Record<string, unknown>;
    if (record._tag === "AgentWorkspaceError" && typeof record.reason === "string")
      return record.reason;
    for (const key of ["cause", "error", "defect", "reasons", "failures"]) {
      const next = record[key];
      const found = Array.isArray(next)
        ? next.reduce<string | null>((hit, entry) => hit ?? visit(entry, depth + 1), null)
        : visit(next, depth + 1);
      if (found !== null) return found;
    }
    return null;
  };
  return visit(error, 0);
};

/** The board's text for a run that did not start, with the cause when one is known. */
const runDidNotStart = (error: { readonly message: string }) => {
  switch (workspaceRefusal(error)) {
    case "conflict":
      return "The run did not start: its run id was already used with different text.";
    case "recovery_required":
      return "The run did not start: the agent needs recovery before it can run.";
    case "storage":
      return "The run did not start: the agent's context could not be read or saved.";
    default:
      return `The run did not start: ${error.message}`;
  }
};

const make = Effect.gen(function* () {
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const launcher = yield* ThreadLaunchService.ThreadLaunchService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const settings = yield* ServerSettingsService;
  const plannerLock = yield* Semaphore.make(1);
  const routing = yield* Effect.serviceOption(RoutingService.RoutingService);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const guide = yield* Effect.serviceOption(ModelGuide.ModelGuide);
  const fail = (reason: string) => new DirectorDispatchError({ reason });

  const readyAgent = (agentId: string) =>
    agents.read(agentId).pipe(
      Effect.mapError(() => fail(`Agent ${agentId} is not on the team.`)),
      Effect.flatMap((agent) =>
        agent.archivedAt || agent.recovery.disposition !== "ready"
          ? Effect.fail(fail(`Agent ${agentId} is archived or needs recovery.`))
          : Effect.succeed(agent),
      ),
    );

  const readShell = (threadId: ThreadId) =>
    threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => fail("Could not read the worker conversation.")));

  /**
   * The item's worker conversation on the provider instance its agent uses now. A conversation
   * stays on the instance it was made on, so when the agent has moved (one account on a usage
   * hold, its work moved to another) a retry in the first conversation would run on the old
   * instance again and fail at once. Such a retry gets its own conversation on the current
   * instance, the same move the Director's planner makes; the first conversation is kept.
   */
  const isSupersededWorkerArchivable = (shell: OrchestrationV2ThreadShell): boolean =>
    shell.archivedAt === null &&
    shell.deletedAt == null &&
    shell.pinnedAt == null &&
    shell.activeRunId == null &&
    shell.activityRunStatus == null &&
    shell.pendingRuntimeRequest == null &&
    shell.pendingAccessRequest == null &&
    !shell.pendingBackgroundTasks?.length &&
    (shell.status === "idle" ||
      shell.status === "failed" ||
      shell.status === "cancelled" ||
      shell.status === "completed");

  const archiveSupersededWorkers = (
    item: KernelItem,
    activeThreadId: ThreadId,
    supersededIds: ReadonlyArray<ThreadId>,
  ) => {
    const targets = [...new Set(supersededIds)].filter((id) => id !== activeThreadId);
    if (targets.length === 0) return Effect.void;
    return Effect.forEach(
      targets,
      (supersededId) =>
        Effect.gen(function* () {
          const supersededShell = yield* threads.getThreadShell(supersededId);
          if (supersededShell === null || !isSupersededWorkerArchivable(supersededShell)) return;
          yield* threads.dispatch({
            type: "thread.archive",
            commandId: CommandId.make(
              `director:${item.id}:supersede-archive:${supersededId}:v${item.revision}`,
            ),
            threadId: supersededId,
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.void,
          ),
        ),
      { concurrency: 4, discard: true },
    );
  };

  const workerThread = (itemId: DirectorItemId, instanceId: string) =>
    Effect.gen(function* () {
      const first = directorItemThreadId(itemId);
      const shell = yield* readShell(first);
      if (shell === null || shell.modelSelection.instanceId === instanceId)
        return { threadId: first, shell, superseded: [] as ReadonlyArray<ThreadId> };
      const moved = directorItemThreadId(itemId, instanceId);
      return {
        threadId: moved,
        shell: yield* readShell(moved),
        superseded: [first] as ReadonlyArray<ThreadId>,
      };
    });

  /**
   * Use the router's quota comparison first. Its answer is advisory: a provider may have
   * disappeared, changed billing or acquired a hold since that snapshot. Check each candidate
   * once before starting, using the same path for parked items and the planner.
   */
  const runAccount = (input: {
    readonly planned: ModelSelection;
    readonly fallbacks: ReadonlyArray<ModelSelection>;
    readonly settings: ServerSettings;
    readonly guide: OrgModelGuide | null;
    readonly reason: string;
    readonly what: "this item" | "the Director planner";
    readonly balance: boolean;
    /** Someone chose this account by name, so its agent floor does not apply. */
    readonly pinned?: boolean;
    /** Whose run it is. The system auditor keeps its own order, with no floor or pace. */
    readonly laneAgentId: string;
    readonly localOnly: boolean;
    readonly deferLocal?: boolean;
    readonly avoidFamilies?: ReadonlySet<ModelGuide.ModelFamily>;
    /** Canonical `(instanceId:model)` keys whose circuit breaker is blocked (avoid when a fallback exists). */
    readonly openProviders?: ReadonlySet<string>;
  }) =>
    Effect.gen(function* () {
      type RunAccountRefusalKind =
        | "usage_limit"
        | "circuit_open"
        | "local_busy"
        | "account_floor"
        | "model_unavailable"
        | "admit_refused";
      type RunAccountRefusal = {
        readonly kind: RunAccountRefusalKind;
        readonly selection: ModelSelection;
        readonly message: string;
        readonly resetAt?: string | null;
      };
      const { planned, what, localOnly } = input;
      const kept = { selection: planned, reason: input.reason };
      const unavailable: RunAccountRefusal = {
        kind: "model_unavailable",
        selection: planned,
        message: localOnly
          ? "The local model is unavailable."
          : "No eligible subscription or configured local model is available.",
        resetAt: null,
      };
      if (ModelGuide.retiredModel(planned.model) || (localOnly && planned.instanceId !== "local"))
        return { ...kept, refusal: unavailable };
      if (Option.isNone(registry) || Option.isNone(routing))
        return { ...kept, refusal: unavailable };
      const fallbacks = localOnly
        ? []
        : input.fallbacks.filter((p) => !ModelGuide.retiredModel(p.model));
      const moved = localOnly
        ? null
        : yield* routing.value.scheduledRunAccount({
            current: planned,
            fallback: fallbacks[0] ?? null,
            what,
            ...(input.balance ? { balanceSameDriver: true } : { onlyWhenHeld: true }),
          });
      const providers = yield* registry.value.getProviders.pipe(Effect.orElseSucceed(() => []));
      const byId = new Map(providers.map((provider) => [provider.instanceId, provider]));
      const key = (pick: ModelSelection) => `${pick.instanceId}\0${pick.model}`;
      const explicit = new Set<string>();
      const candidates = new Map<string, ModelSelection>();
      // Each listed account, followed by its unlisted siblings. Only the listed one is ranked.
      const groupOf = new Map<string, ModelSelection>();
      const addGroup = (base: ModelSelection) => {
        explicit.add(key(base));
        candidates.set(key(base), base);
        groupOf.set(key(base), base);
        const driver = byId.get(base.instanceId)?.driver;
        if (!driver || localOnly || base.instanceId === "local") return;
        for (const provider of providers) {
          if (provider.driver !== driver || provider.instanceId === "local") continue;
          const sibling = { ...base, instanceId: provider.instanceId };
          if (candidates.has(key(sibling))) continue;
          candidates.set(key(sibling), sibling);
          groupOf.set(key(sibling), base);
        }
      };
      addGroup(planned);
      for (const fallback of fallbacks) addGroup(fallback);
      // A sibling may have its own effort configured. Use the router only for ordering.
      const preferred = moved && candidates.get(key(moved.selection));
      if (preferred) candidates.delete(key(preferred));
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const pacing =
        input.laneAgentId === "org:system-auditor"
          ? accountPacing(null, [], now)
          : accountPacing(input.guide, providers, now);
      const groups = [
        ...(preferred ? [{ base: preferred, members: [preferred] }] : []),
        ...[...new Set(groupOf.values())].map((base) => ({
          base,
          members: [...candidates.values()].filter((pick) => groupOf.get(key(pick)) === base),
        })),
      ];
      const ordered = (
        input.balance
          ? rankByPace(
              groups,
              ({ base }) => (explicit.has(key(base)) ? pacing.headroom(base) : null),
              groups.find(({ base }) => key(base) === key(planned)),
            )
          : groups
      ).flatMap(({ members }) => members);
      // Keep the router's order within each group. A scarce or held first choice
      // should not hide a later subscription with room.
      const ready: ModelSelection[] = [];
      const scarce: ModelSelection[] = [];
      // An account with an agent floor and no fresh reading only stands in for the others.
      const unread: ModelSelection[] = [];
      const atFloor: ModelSelection[] = [];
      for (const selection of ordered) {
        const provider = byId.get(selection.instanceId);
        if (
          !offersDirectorModel(provider, input.settings, selection.model, {
            requireAutoPilotOptIn: !explicit.has(key(selection)),
          })
        )
          continue;
        const floor =
          input.pinned && key(selection) === key(planned) ? "clear" : pacing.floor(selection);
        if (floor !== "clear") {
          (floor === "unread" && explicit.size > 1 ? unread : atFloor).push(selection);
          continue;
        }
        const meter =
          provider &&
          (input.balance || what === "the Director planner") &&
          directorMeter(provider, now, selection.model);
        if (meter && isOverRebalanceLine(meter)) scarce.push(selection);
        else ready.push(selection);
      }
      const isAvoided = (selection: ModelSelection) => {
        if (!input.avoidFamilies || input.avoidFamilies.size === 0) return false;
        const family = ModelGuide.modelFamily(selection.model);
        return family !== null && input.avoidFamilies.has(family);
      };
      // A review tries every other family first, an unread account included, before the author's own.
      const inOrder = [...ready, ...scarce, ...unread];
      const attemptOrder = [
        ...inOrder.filter((selection) => !isAvoided(selection)),
        ...inOrder.filter(isAvoided),
      ];
      let usageLimitRefusal: RunAccountRefusal | null = null;
      let otherRefusal: RunAccountRefusal | null = null;
      const held = new Set<string>();
      for (const selection of attemptOrder) {
        if (isSelectionInOpenProviders(input.openProviders, selection)) {
          otherRefusal ??= {
            kind: "circuit_open",
            selection,
            message: `${ModelGuide.accountName(input.guide, selection.instanceId)} is cooling down after a provider limit.`,
            resetAt: null,
          };
          held.add(key(selection));
          continue;
        }
        if (selection.instanceId === "local" && input.deferLocal) {
          otherRefusal ??= {
            kind: "local_busy",
            selection,
            message: "Local inference is busy. Waiting for the next capacity check.",
            resetAt: DateTime.formatIso(DateTime.makeUnsafe(now + 5 * 60_000)),
          };
          continue;
        }
        const denied = yield* routing.value.admitTurn({
          instanceId: selection.instanceId,
          model: selection.model,
          startedByUser: false,
        });
        if (denied !== null) {
          const entry: RunAccountRefusal = {
            kind: denied.failureClass === "usage_limit" ? "usage_limit" : "admit_refused",
            selection,
            message: denied.message,
            resetAt: denied.resetAt ?? null,
          };
          if (entry.kind === "usage_limit") {
            usageLimitRefusal ??= entry;
          } else {
            otherRefusal ??= entry;
          }
          held.add(key(selection));
          continue;
        }
        // The first choice could have run, but another account is further under its weekly pace.
        const paced = !held.has(key(planned)) && ready.some((pick) => key(pick) === key(planned));
        const reason =
          moved && selection === preferred
            ? moved.reason
            : selection === planned
              ? ""
              : pacing.floor(planned) !== "clear" || paced
                ? explainChoice([planned, ...fallbacks], selection, (pick) =>
                    pacing.describe(pick, held.has(key(pick)) ? "held" : undefined),
                  )
                : `${ModelGuide.accountName(input.guide, planned.instanceId)} has limited capacity or is unavailable, so ${what} started on ${ModelGuide.accountName(input.guide, selection.instanceId)}.`;
        return {
          selection,
          reason: `${input.reason} ${reason}`.trim().slice(0, 1000),
          refusal: null,
        };
      }
      const waiting: RunAccountRefusal | undefined = atFloor[0] && {
        kind: "account_floor",
        selection: atFloor[0],
        message:
          pacing.floor(atFloor[0]) === "unread"
            ? pacing.readingWait(atFloor[0])
            : `Waiting for an account with room: ${pacing.describe(atFloor[0])}.`,
        resetAt: null,
      };
      const finalRefusal = usageLimitRefusal ?? otherRefusal ?? waiting ?? unavailable;
      return { selection: finalRefusal.selection, reason: input.reason, refusal: finalRefusal };
    });

  /** The model and account names people read on the card. */
  const describeRun = (selection: ModelSelection, reason: string, runId: string) =>
    Effect.gen(function* () {
      const current = Option.isSome(guide) ? yield* guide.value.current : null;
      const providers = Option.isSome(registry) ? yield* registry.value.getProviders : [];
      const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
      const listed = provider?.models.find((entry) => entry.slug === selection.model)?.name;
      const at = yield* DateTime.now;
      return {
        selection,
        modelName: (current?.models[selection.model] ?? listed ?? selection.model).slice(0, 120),
        accountName: ModelGuide.accountName(
          current,
          selection.instanceId,
          provider?.displayName,
        ).slice(0, 120),
        reason: reason.slice(0, 1000),
        runId,
        at: DateTime.formatIso(at),
      } satisfies DirectorItemRanOn;
    });

  const dependencyAuthorModels = (dependsOn: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (dependsOn.length === 0 || Option.isNone(sql)) return [];
      const rows = yield* sql.value<{ readonly ran_on_json: string | null }>`
        SELECT ran_on_json FROM director_items
        WHERE id IN ${sql.value.in(dependsOn)} AND ran_on_json IS NOT NULL
      `.pipe(Effect.orElseSucceed(() => []));
      const models: string[] = [];
      for (const row of rows) {
        if (row.ran_on_json === null) continue;
        const ranOn = decodeRanOnModelOption(row.ran_on_json);
        if (Option.isSome(ranOn)) {
          const model = ranOn.value.selection.model.trim();
          if (model.length > 0) models.push(model);
        }
      }
      return models;
    });

  const privateDependencyLane = (dependsOn: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (dependsOn.length === 0 || Option.isNone(sql)) return null;
      const seen = new Set<string>();
      let frontier = [...new Set(dependsOn)];
      while (frontier.length > 0) {
        const batch = frontier.filter((id) => !seen.has(id));
        if (batch.length === 0) return null;
        for (const id of batch) seen.add(id);
        const rows = yield* sql.value<{
          readonly id: string;
          readonly lane_agent_id: string | null;
          readonly requested_by_agent_id: string | null;
          readonly depends_on_json: string | null;
        }>`
          SELECT id, lane_agent_id, requested_by_agent_id, depends_on_json
          FROM director_items
          WHERE id IN ${sql.value.in(batch)}
        `.pipe(
          Effect.mapError(() =>
            fail("Could not verify whether dependencies belong to a private lane."),
          ),
        );
        const next: string[] = [];
        for (const row of rows) {
          if (isClaudeOnlyLane(row.lane_agent_id)) return row.lane_agent_id!;
          if (isClaudeOnlyLane(row.requested_by_agent_id)) return row.requested_by_agent_id!;
          if (row.depends_on_json === null) continue;
          const deps = decodeDependsOnOption(row.depends_on_json);
          if (Option.isNone(deps)) continue;
          for (const dep of deps.value) {
            if (typeof dep === "string" && dep.length > 0 && !seen.has(dep)) next.push(dep);
          }
        }
        frontier = next;
      }
      return null;
    });

  /** The agent, settings and the model and account the item runs on if it starts now. */
  const runTarget = (
    item: KernelItem,
    options?: { readonly openProviders?: ReadonlySet<string> },
  ) =>
    Effect.gen(function* () {
      if (item.laneAgentId === null) return yield* fail("No agent is assigned.");
      const agent = yield* readyAgent(item.laneAgentId);
      const current = yield* settings.getSettings.pipe(
        Effect.mapError(() => fail("Could not read settings.")),
      );
      const privateLane = isClaudeOnlyLane(item.laneAgentId)
        ? item.laneAgentId
        : yield* privateDependencyLane(item.dependsOn);
      const localOnly = privateLane !== null;
      const effectiveLaneId = privateLane ?? item.laneAgentId;
      const privateSeat =
        localOnly && item.jobKind !== "sweep" && privateLane !== item.laneAgentId
          ? yield* agents.read(privateLane).pipe(
              Effect.map((owner) => owner.profile.modelSelection),
              Effect.orElseSucceed(() => null),
            )
          : null;
      // The item's own model first (the guide's pick for its job kind, or a pin); else a
      // department may run its helpers on a cheaper model than the owner itself.
      // In a private lane, non-sweep work prefers the lane's own local seat (thinking model)
      // over helperModelSelection.
      const own =
        localOnly && item.jobKind !== "sweep"
          ? ([
              agent.profile.modelSelection,
              agent.profile.helperModelSelection,
              privateSeat,
              current.defaultModelSelection,
            ].find(
              (pick) =>
                pick != null &&
                isClaudeAccount(pick.instanceId) &&
                !ModelGuide.retiredModel(pick.model),
            ) ?? null)
          : (agent.profile.helperModelSelection ??
            agent.profile.modelSelection ??
            current.defaultModelSelection);
      const currentGuide = ModelGuide.boardGuide(
        Option.isSome(guide) ? yield* guide.value.current : null,
        effectiveLaneId,
      );
      const authorModels =
        !localOnly &&
        item.laneAgentId !== "org:system-auditor" &&
        item.model?.source === "guide" &&
        item.jobKind === "review" &&
        currentGuide !== null
          ? yield* dependencyAuthorModels(item.dependsOn)
          : [];
      const avoidFamilies = new Set(
        authorModels
          .map((model) => ModelGuide.modelFamily(model))
          .filter((family): family is ModelGuide.ModelFamily => family !== null),
      );
      // Guide-picked items re-read the live model guide on every dispatch so edits to
      // org/models.json take effect immediately instead of replaying a stale model stored when
      // the item was filed. Explicit pins (source !== "guide") stay verbatim.
      const effectiveModel =
        item.model?.source === "guide" && item.jobKind != null && currentGuide !== null
          ? (ModelGuide.resolveItemModel({
              guide: currentGuide,
              jobKind: item.jobKind,
              pinned: null,
              laneAgentId: effectiveLaneId,
              ...(authorModels.length > 0 ? { authorModels } : {}),
            }) ?? (localOnly ? null : item.model))
          : (item.model ?? null);
      const privatePick = localOnly
        ? ModelGuide.claudeOnlyRunModel({
            guide: currentGuide,
            laneAgentId: privateLane,
            jobKind: item.jobKind ?? null,
            model: effectiveModel,
            own,
          })
        : null;
      const planned = localOnly ? privatePick?.selection : (effectiveModel?.selection ?? own);
      if (!planned) {
        if (localOnly)
          return yield* new DirectorDispatchError({
            reason:
              privateLane === item.laneAgentId
                ? "This lane requires a local model."
                : "This item depends on private work and requires a local model.",
            providerLimit: true,
            usageLimit: false,
            resetAt: null,
          });
        return yield* fail(`Agent ${agent.profile.id} has no model and there is no default model.`);
      }
      const guided = effectiveModel?.source === "guide";
      // Owner requests, commitments, urgent work and explicit model pins retain precedence.
      // Keep the private lane local even when the gateway is full. Reuse the normal
      // provider hold to release the slot without spending a worker attempt.
      const background =
        guided &&
        (item.origin === "director" || item.origin === "worker" || item.origin === "schedule") &&
        (item.priority === "normal" || item.priority === "low") &&
        !item.ownerApprovedAt &&
        !item.hardStopApprovedAt &&
        item.attempts <= 1;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const fallbacks = guided
        ? (effectiveModel.fallbacks ?? (effectiveModel.fallback ? [effectiveModel.fallback] : []))
        : effectiveModel === null
          ? ModelGuide.fallbacksForSelection(currentGuide, planned, item.laneAgentId)
          : [];
      const deferLocal =
        background &&
        (planned.instanceId === "local" ||
          fallbacks.some((candidate) => candidate.instanceId === "local")) &&
        (yield* Effect.promise(() => directorLocalBusy(now)));
      const chosen = yield* runAccount({
        planned,
        settings: current,
        guide: currentGuide,
        laneAgentId: agent.profile.id,
        localOnly,
        pinned: effectiveModel !== null && !guided,
        deferLocal,
        what: "this item",
        balance: guided,
        reason: privatePick?.reason ?? effectiveModel?.reason ?? "The agent's own model.",
        fallbacks,
        ...(avoidFamilies.size > 0 ? { avoidFamilies } : {}),
        ...(options?.openProviders && options.openProviders.size > 0
          ? { openProviders: options.openProviders }
          : {}),
      });
      return { agent, current, chosen };
    });

  const providerHeld: DirectorDispatch["Service"]["providerHeld"] = (item) =>
    Option.isNone(routing)
      ? Effect.succeed(true)
      : runTarget(item).pipe(
          Effect.map(({ chosen }) => chosen.refusal !== null),
          Effect.catchCause(() => Effect.succeed(true)),
        );

  const providerKeyHeld: NonNullable<DirectorDispatch["Service"]["providerKeyHeld"]> = (
    providerKey,
  ) =>
    Effect.gen(function* () {
      if (Option.isNone(routing)) return true;
      const parsed = parseProviderCircuitKey(providerKey);
      if (parsed === null) return true;
      const denied = yield* routing.value
        .admitTurn({
          instanceId: parsed.instanceId,
          model: parsed.model,
          startedByUser: false,
        })
        .pipe(Effect.orElseSucceed(() => ({ message: "Unable to verify provider hold." })));
      return denied !== null;
    });

  const resolveProvider: NonNullable<DirectorDispatch["Service"]["resolveProvider"]> = (
    item,
    options,
  ) =>
    runTarget(item, options).pipe(
      Effect.map(({ chosen }) =>
        selectionCircuitKey(chosen.refusal !== null ? chosen.refusal.selection : chosen.selection),
      ),
      Effect.catchCause(() =>
        Effect.succeed(
          selectionKeyOrInstance(item.ranOn?.selection) ??
            selectionKeyOrInstance(item.model?.selection) ??
            null,
        ),
      ),
    );

  const start = (
    item: KernelItem,
    attempt: number,
    standingRules?: ReadonlyArray<string>,
    options?: { readonly openProviders?: ReadonlySet<string> },
  ) =>
    Effect.gen(function* () {
      const { agent, current, chosen } = yield* runTarget(item, options);
      if (chosen.refusal !== null)
        return yield* new DirectorDispatchError({
          reason: chosen.refusal.message,
          providerLimit: true,
          usageLimit: chosen.refusal.kind === "usage_limit",
          resetAt: chosen.refusal.resetAt ?? null,
          providerKey: selectionCircuitKey(chosen.refusal.selection),
        });
      const key = agent.profile.projectKey
        ? decodeProjectKey(agent.profile.projectKey)
        : Option.none();
      const projectId =
        item.projectId ??
        (Option.isSome(key)
          ? ProjectId.make(key.value[1])
          : (yield* folders.ensureScratchProject.pipe(
              Effect.mapError(() => fail("Could not prepare the agent's personal workspace.")),
            )).projectId);
      const modelSelection = chosen.selection;
      const { threadId, shell, superseded } = yield* workerThread(
        item.id,
        modelSelection.instanceId,
      );
      // Ids in a moved conversation name its instance, so they never collide with the first one's.
      const moved =
        threadId === directorItemThreadId(item.id) ? "" : `:${modelSelection.instanceId}`;
      if (shell === null) {
        yield* launcher
          .launch({
            commandId: CommandId.make(`director:${item.id}:prepare${moved}`),
            threadId,
            prepareOnly: true,
            projectId,
            title: `Director: ${item.title}`,
            modelSelection,
            runtimeMode:
              agent.profile.runtimeMode === "inherit"
                ? current.defaultRuntimeMode
                : agent.profile.runtimeMode,
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(Effect.mapError(() => fail("Could not prepare the worker conversation.")));
      } else if (shell.archivedAt !== null) {
        return yield* fail("The worker conversation was archived.");
      }
      // Owned by the lane agent, so its tool switches and identity apply to the worker.
      const evictedWorkers = yield* agents
        .attachWorker(agent.profile.id, threadId)
        .pipe(
          Effect.mapError((error) =>
            fail(`Could not attach the worker to its agent. ${error.message}`),
          ),
        );
      yield* AgentWorkspace.archiveEvictedWorkers(threads, evictedWorkers);
      // A quota refusal refunds the attempt number. The board revision still advances, so the
      // next dispatch gets fresh ids even when it uses the same account and attempt number.
      const runKey = `${directorRunKey(item, attempt)}:v${item.revision}${moved}`;
      const sent = yield* threads
        .sendToThread({
          projectId: shell?.projectId ?? projectId,
          commandId: CommandId.make(`director:${item.id}:${runKey}`),
          threadId,
          messageId: MessageId.make(`director-item:${item.id}:${runKey}`),
          text: workerPrompt(item, attempt, standingRules),
          attachments: [],
          // The conversation may have run another model on this account before.
          modelSelection,
          mode: "queue",
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(Effect.mapError((error) => fail(runDidNotStart(error))));
      const supersededIds = [
        ...superseded,
        ...(item.threadId !== null && item.threadId !== threadId ? [item.threadId] : []),
      ];
      yield* archiveSupersededWorkers(item, threadId, supersededIds);
      const ranOn = yield* describeRun(modelSelection, chosen.reason, sent.run.id);
      return { threadId, runId: sent.run.id, projectId: shell?.projectId ?? projectId, ranOn };
    });

  const note: DirectorDispatch["Service"]["note"] = (input) =>
    Effect.gen(function* () {
      const shell = yield* readShell(input.threadId);
      if (shell === null) return yield* fail("The worker conversation is gone.");
      if (shell.archivedAt !== null) return yield* fail("The worker conversation was archived.");
      // This continuation stays on its worker. Never resume a legacy cloud
      // thread for private work, even when the original item predated the rule.
      const owner = yield* agents
        .threadAgent(input.threadId)
        .pipe(Effect.mapError(() => fail("Could not verify the worker's owner.")));
      if (!owner || owner.archived) return yield* fail("The worker has no active owner.");
      const selection = shell.modelSelection;
      if (
        (isClaudeOnlyLane(owner.agentId) && selection.instanceId !== "local") ||
        Option.isNone(registry) ||
        Option.isNone(routing)
      )
        return yield* fail("The worker's account is not eligible.");
      const providers = yield* registry.value.getProviders.pipe(Effect.orElseSucceed(() => []));
      const current = yield* settings.getSettings.pipe(
        Effect.mapError(() => fail("Could not read settings.")),
      );
      if (
        !offersDirectorModel(
          providers.find((p) => p.instanceId === selection.instanceId),
          current,
          selection.model,
        )
      )
        return yield* fail("The worker's model is unavailable.");
      const refused = yield* routing.value.admitTurn({
        instanceId: selection.instanceId,
        model: selection.model,
        startedByUser: false,
      });
      if (refused)
        return yield* new DirectorDispatchError({
          reason: refused.message,
          providerLimit: true,
          usageLimit: refused.failureClass === "usage_limit",
          resetAt: refused.resetAt ?? null,
          providerKey: selectionCircuitKey(selection),
        });
      const sent = yield* threads
        .sendToThread({
          projectId: input.projectId ?? shell.projectId,
          commandId: CommandId.make(`director:${input.key}`),
          threadId: input.threadId,
          messageId: MessageId.make(`director-item:${input.key}`),
          text: input.text,
          modelSelection: selection,
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(Effect.mapError((error) => fail(runDidNotStart(error))));
      return { runId: sent.run.id };
    });

  const interrupt: DirectorDispatch["Service"]["interrupt"] = (input) =>
    Effect.gen(function* () {
      const shell = yield* threads.getThreadShell(input.threadId);
      if (shell === null) return;
      yield* threads.interruptThread({
        projectId: input.projectId ?? shell.projectId,
        commandId: CommandId.make(`director:${input.itemId}:interrupt:${input.runId ?? "active"}`),
        threadId: input.threadId,
        ...(input.runId === null ? {} : { runId: RunId.make(input.runId) }),
        reason: input.reason,
      });
    }).pipe(Effect.ignore);

  /**
   * Dedicated background planner thread (`director-planner:<agentId>:<instanceId>`). Always kept
   * separate from `agent.primaryThreadId` so the owner's interactive Director chat stays clean, fast,
   * and never queues behind automated kernel/scout planning turns.
   */
  const resolvePlannerDestination = (
    agent: WorkspaceAgent,
    primaryThreadId: string,
    shell: OrchestrationV2ThreadShell | null,
  ) =>
    Effect.gen(function* () {
      const baseModel = agent.profile.modelSelection ?? shell?.modelSelection ?? null;
      if (baseModel === null) return null;
      const currentGuide = ModelGuide.boardGuide(
        Option.isSome(guide) ? yield* guide.value.current : null,
        agent.profile.id,
      );
      const current = yield* settings.getSettings.pipe(
        Effect.mapError(() => fail("Could not read the server settings.")),
      );
      const chosen = yield* runAccount({
        planned: baseModel,
        fallbacks: ModelGuide.fallbacksForSelection(currentGuide, baseModel, agent.profile.id),
        laneAgentId: agent.profile.id,
        localOnly: isClaudeOnlyLane(agent.profile.id),
        settings: current,
        guide: currentGuide,
        balance: false,
        what: "the Director planner",
        reason: "The Director's model.",
      });
      if (chosen.refusal !== null) return null;
      const model = chosen.selection;
      // A former planner may now be the interactive primary. Give the alternate
      // destination its own launch command so replay cannot return the old thread.
      const defaultId = `director-planner:${agent.profile.id}:${model.instanceId}`;
      const suffix = defaultId === primaryThreadId ? ":background" : "";
      const threadId = ThreadId.make(defaultId + suffix);
      return { model, suffix, threadId };
    });

  const plannerThread = (agent: WorkspaceAgent, primaryThreadId: string) =>
    Effect.gen(function* () {
      const shell = yield* threads
        .getThreadShell(ThreadId.make(primaryThreadId))
        .pipe(Effect.mapError(() => fail("Could not read the Director's conversation.")));
      if (shell === null) return null;
      const resolved = yield* resolvePlannerDestination(agent, primaryThreadId, shell);
      if (resolved === null) return null;
      const { model, suffix, threadId } = resolved;
      if (
        (yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null))) === null
      ) {
        const current = yield* settings.getSettings.pipe(
          Effect.mapError(() => fail("Could not read the server settings.")),
        );
        yield* launcher
          .launch({
            commandId: CommandId.make(
              `director:planner-thread:${agent.profile.id}:${model.instanceId}${suffix}`,
            ),
            threadId,
            prepareOnly: true,
            projectId: shell.projectId,
            title: `${agent.profile.name} (Planner)`,
            modelSelection: model,
            runtimeMode:
              agent.profile.runtimeMode === "inherit"
                ? current.defaultRuntimeMode
                : agent.profile.runtimeMode,
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.mapError(() => fail("Could not prepare the Director's planner conversation.")),
          );
      }
      if (!(agent.threadIds ?? []).includes(threadId) && agent.primaryThreadId !== threadId) {
        yield* agents
          .save({
            agent: {
              ...agent,
              // Keep the owner's interactive primaryThreadId untouched; attach planner as a secondary thread.
              threadIds: [...new Set([...(agent.threadIds ?? []), primaryThreadId, threadId])],
            },
            expectedRevision: agent.revision,
          })
          .pipe(
            Effect.mapError(() => fail("Could not register the Director's planner conversation.")),
          );
      }
      const fresh = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(() => fail("Could not read the Director's planner conversation.")));
      return fresh === null ? null : { shell: fresh, model };
    });

  const reconcileSupersededPlannerRuns: NonNullable<
    DirectorDispatch["Service"]["reconcileSupersededPlannerRuns"]
  > = (input) =>
    Effect.gen(function* () {
      if (Option.isNone(sql)) return 0;
      let activePlannerThreadId = input.activePlannerThreadId ?? null;
      if (activePlannerThreadId === null) {
        const agent = yield* agents
          .read(input.directorAgentId)
          .pipe(Effect.orElseSucceed(() => null));
        if (agent === null || !agent.primaryThreadId) return 0;
        const primaryShell =
          agent.profile.modelSelection !== null && agent.profile.modelSelection !== undefined
            ? null
            : yield* threads
                .getThreadShell(ThreadId.make(agent.primaryThreadId))
                .pipe(Effect.orElseSucceed(() => null));
        const resolved = yield* resolvePlannerDestination(
          agent,
          agent.primaryThreadId,
          primaryShell,
        ).pipe(Effect.orElseSucceed(() => null));
        if (resolved === null) return 0;
        activePlannerThreadId = resolved.threadId;
      }

      const prefix = `director-planner:${input.directorAgentId}:`;
      const rows = yield* sql.value<{
        run_id: string;
        thread_id: string;
        status: string;
        user_message_id: string | null;
        admission_hold_reason: string | null;
        requested_at: string | null;
        completed_at: string | null;
      }>`
        SELECT
          run_id,
          thread_id,
          status,
          json_extract(payload_json, '$.userMessageId') AS user_message_id,
          json_extract(payload_json, '$.admissionHoldReason') AS admission_hold_reason,
          requested_at,
          completed_at
        FROM orchestration_v2_projection_runs
        WHERE thread_id GLOB 'director-planner:*'
          AND substr(thread_id, 1, length(${prefix})) = ${prefix}
          AND status IN ('queued', 'completed')
          AND json_extract(payload_json, '$.userMessageId') GLOB 'director-planner:*'
        ORDER BY requested_at ASC, ordinal ASC
      `.pipe(Effect.orElseSucceed(() => []));

      const latestCompletedRequestedMs = new Map<string, number>();
      for (const row of rows) {
        if (row.status !== "completed" || row.completed_at === null || row.requested_at === null) {
          continue;
        }
        const goalId = plannerScoutGoalId(row.user_message_id);
        if (goalId === null) continue;
        const requestedMs = Date.parse(row.requested_at);
        const completedMs = Date.parse(row.completed_at);
        if (!Number.isFinite(requestedMs) || !Number.isFinite(completedMs)) continue;
        if (requestedMs > completedMs) continue;
        const current = latestCompletedRequestedMs.get(goalId);
        if (current === undefined || requestedMs > current) {
          latestCompletedRequestedMs.set(goalId, requestedMs);
        }
      }

      let cancelled = 0;
      for (const row of rows) {
        if (row.status !== "queued") continue;
        if (row.admission_hold_reason !== null) continue;
        const goalId = plannerScoutGoalId(row.user_message_id);
        if (goalId === null) continue;
        const requestedMs = row.requested_at === null ? Number.NaN : Date.parse(row.requested_at);
        const latestForGoal = latestCompletedRequestedMs.get(goalId);
        const supersededByCompletion =
          Number.isFinite(requestedMs) &&
          latestForGoal !== undefined &&
          latestForGoal > requestedMs;
        const strandedOnRetiredPlannerThread = row.thread_id !== activePlannerThreadId;
        if (!supersededByCompletion && !strandedOnRetiredPlannerThread) continue;

        const ok = yield* threads
          .dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`director:reconcile-planner-queued:${row.run_id}`),
            threadId: ThreadId.make(row.thread_id),
            runId: RunId.make(row.run_id),
          })
          .pipe(
            Effect.as(true),
            Effect.catchCause(() => Effect.succeed(false)),
          );
        if (ok) cancelled += 1;
      }
      return cancelled;
    });

  // One planner ask at a time: the first may move the Director to a new conversation, and asks
  // made at the same moment (several new outcomes at once) must read the agent after that move,
  // or their saves conflict and the asks are lost.
  const askPlanner: DirectorDispatch["Service"]["askPlanner"] = (input) =>
    Effect.gen(function* () {
      const agent = yield* readyAgent(input.directorAgentId);
      if (!agent.primaryThreadId) return false;
      const target = yield* plannerThread(agent, agent.primaryThreadId);
      if (target === null) return false;
      const incomingMessageId = `${DIRECTOR_PLANNER_MESSAGE_PREFIX}${input.key}`;
      yield* reconcileSupersededPlannerRuns({
        directorAgentId: input.directorAgentId,
        activePlannerThreadId: target.shell.id,
      }).pipe(Effect.ignore);
      // Apply to this queued turn only, after failover. Preserve the agent profile,
      // thread defaults, and any other model or explicit effort choice.
      let modelSelection = target.model;
      const options = target.model.options;
      if (
        input.escalate &&
        target.model.model === "gpt-6.3-astra" &&
        options?.find((option) => option.id === "reasoningEffort")?.value === "medium" &&
        Option.isSome(registry)
      ) {
        const providers = yield* registry.value.getProviders.pipe(Effect.orElseSucceed(() => []));
        if (
          providers.some((p) => p.instanceId === target.model.instanceId && p.driver === "codex")
        ) {
          modelSelection = {
            ...target.model,
            options: options.map((option) =>
              option.id === "reasoningEffort" ? { ...option, value: "high" } : option,
            ),
          };
        }
      }
      yield* threads
        .sendToThread({
          projectId: target.shell.projectId,
          commandId: CommandId.make(`director:planner:${input.key}`),
          threadId: target.shell.id,
          messageId: MessageId.make(incomingMessageId),
          text: input.text,
          attachments: [],
          modelSelection,
          // Background work never steers a conversation Owner may be in.
          mode: "queue",
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(Effect.mapError((error) => fail(`The planner turn did not start: ${error.message}`)));
      return true;
    }).pipe(plannerLock.withPermits(1));

  return DirectorDispatch.of({
    start,
    note,
    interrupt,
    providerHeld,
    providerKeyHeld,
    resolveProvider,
    askPlanner,
    reconcileSupersededPlannerRuns,
  });
});

export const layer = Layer.effect(DirectorDispatch, make);
