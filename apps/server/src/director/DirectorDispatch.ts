import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type DirectorEvidenceSpec,
  type DirectorItemId,
  type DirectorItemModel,
  type DirectorItemRanOn,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { CLAUDE_ACCOUNTS, isClaudeAccount, isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import type { KernelItem } from "./DirectorDecide.ts";
import * as ModelGuide from "./ModelGuide.ts";

/** Planner turns' message ids start with this, which is how their spend is found. */
export const DIRECTOR_PLANNER_MESSAGE_PREFIX = "director-planner:";

export class DirectorDispatchError extends Schema.TaggedError<DirectorDispatchError>()(
  "DirectorDispatchError",
  {
    reason: Schema.String,
    /**
     * Set when nothing started because the only accounts the item may use are on a usage limit
     * (a Claude-only lane with both Claude accounts full). The item then waits for the reset
     * instead of counting a failed attempt.
     */
    providerLimit: Schema.optional(Schema.Boolean),
    resetAt: Schema.optional(Schema.NullOr(Schema.String)),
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
    /** Queues a planner turn in the Director agent's own conversation; false if there is none. */
    readonly askPlanner: (input: {
      readonly directorAgentId: string;
      readonly key: string;
      readonly text: string;
    }) => Effect.Effect<boolean, DirectorDispatchError>;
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
   * The account an item in a Claude-only lane runs on: the same model on the Claude account with
   * the most room, whoever chose the model, then its fallback only when that is also on Claude.
   * A move the router offers to any other account is turned down, so the planned account is
   * kept and the start gate holds the item until a Claude account has room.
   */
  const claudeOnlyAccount = (
    planned: ModelSelection,
    fallback: ModelSelection | null,
    reason: string,
    routerOn: boolean,
  ) =>
    Effect.gen(function* () {
      const kept = { selection: planned, reason };
      if (Option.isNone(routing)) return kept;
      const moved = yield* routing.value.scheduledRunAccount({
        current: planned,
        fallback: fallback !== null && isClaudeAccount(fallback.instanceId) ? fallback : null,
        what: "this item",
        ...(routerOn ? {} : { onlyWhenHeld: true }),
      });
      return moved === null || !isClaudeAccount(moved.selection.instanceId)
        ? kept
        : { selection: moved.selection, reason: `${reason} ${moved.reason}`.slice(0, 1000) };
    });

  /**
   * The account an item runs on. A guided item, with Auto-Pilot routing on, takes the router's
   * existing choice for fresh runs (the same model on the subscription with the most room this
   * week, so both Claude accounts share the load), then the guide's fallback when no account of
   * that kind has room. Otherwise the item keeps its account unless a usage hold there blocks its
   * model: then, router on or off, it runs the same model on another account, else the fallback
   * it names, and only when neither has room does it wait for the reset.
   */
  const runAccount = (
    model: DirectorItemModel | null,
    planned: ModelSelection,
    routerOn: boolean,
  ) =>
    Effect.gen(function* () {
      const kept = {
        selection: planned,
        reason: model?.reason ?? "The agent's own model.",
      };
      if (Option.isNone(routing)) return kept;
      const balanced = model?.source === "guide" && routerOn;
      const moved = yield* routing.value.scheduledRunAccount({
        current: planned,
        fallback: model?.fallback ?? null,
        what: "this item",
        ...(balanced ? {} : { onlyWhenHeld: true }),
      });
      return moved === null
        ? kept
        : { selection: moved.selection, reason: `${kept.reason} ${moved.reason}`.slice(0, 1000) };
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

  /** The agent, settings and the model and account the item runs on if it starts now. */
  const runTarget = (item: KernelItem) =>
    Effect.gen(function* () {
      if (item.laneAgentId === null) return yield* fail("No agent is assigned.");
      const agent = yield* readyAgent(item.laneAgentId);
      const current = yield* settings.getSettings.pipe(
        Effect.mapError(() => fail("Could not read settings.")),
      );
      // The item's own model first (the guide's pick for its job kind, or a pin); else a
      // department may run its helpers on a cheaper model than the owner itself.
      const own =
        agent.profile.helperModelSelection ??
        agent.profile.modelSelection ??
        current.defaultModelSelection;
      const currentGuide = Option.isSome(guide) ? yield* guide.value.current : null;
      // Guide-picked items re-read the live model guide on every dispatch so edits to
      // org/models.json take effect immediately instead of replaying a stale model stored when
      // the item was filed. Explicit pins (source !== "guide") stay verbatim.
      const effectiveModel =
        item.model?.source === "guide" && item.jobKind != null && currentGuide !== null
          ? (ModelGuide.resolveItemModel({
              guide: currentGuide,
              jobKind: item.jobKind,
              pinned: null,
              laneAgentId: item.laneAgentId,
            }) ?? item.model)
          : (item.model ?? null);
      // A Claude-only lane is read again on every dispatch: whatever was stored or pinned, the
      // run starts on a Claude account or not at all.
      if (isClaudeOnlyLane(item.laneAgentId)) {
        const target = ModelGuide.claudeOnlyRunModel({
          guide: currentGuide,
          laneAgentId: item.laneAgentId,
          jobKind: item.jobKind ?? null,
          model: effectiveModel,
          own,
        });
        if (target === null)
          return yield* fail(
            `${item.laneAgentId} work runs only on on-prem Local or the Claude accounts, and neither the item, its agent nor the model guide names an allowed model.`,
          );
        const chosen = yield* claudeOnlyAccount(
          target.selection,
          target.fallback,
          target.reason,
          current.routingMode === "automatic",
        );
        return { agent, current, chosen };
      }
      const planned = effectiveModel?.selection ?? own;
      if (planned === null)
        return yield* fail(`Agent ${agent.profile.id} has no model and there is no default model.`);
      const chosen = yield* runAccount(
        effectiveModel,
        planned,
        current.routingMode === "automatic",
      );
      return { agent, current, chosen };
    });

  /**
   * Where an item in a Claude-only lane may start: the account it landed on, else the same model
   * on the other Claude account, checked before anything is sent; never an account outside
   * Claude. A quota that cannot be read counts as on a limit. Null with the first refusal when
   * every Claude account is held.
   */
  const claudeOnlyStart = (picked: {
    readonly selection: ModelSelection;
    readonly reason: string;
  }) =>
    Effect.gen(function* () {
      if (Option.isNone(routing)) return { chosen: picked, refusal: null };
      const providers = Option.isSome(registry) ? yield* registry.value.getProviders : [];
      const others = CLAUDE_ACCOUNTS.filter(
        (id) =>
          id !== picked.selection.instanceId &&
          providers.some(
            (provider) =>
              provider.instanceId === id &&
              (provider.models.length === 0
                ? id !== "local" && picked.selection.instanceId !== "local"
                : provider.models.some((model) => model.slug === picked.selection.model)),
          ),
      ).map((id) => ({ ...picked.selection, instanceId: ProviderInstanceId.make(id) }));
      let refusal: { readonly message: string; readonly resetAt?: string | null } | null = null;
      for (const selection of [picked.selection, ...others]) {
        const refused = yield* routing.value.admitTurn({
          instanceId: selection.instanceId,
          model: selection.model,
          startedByUser: false,
        });
        if (refused === null)
          return {
            chosen:
              selection === picked.selection
                ? picked
                : {
                    selection,
                    reason:
                      `${picked.reason} ${ModelGuide.accountName(null, picked.selection.instanceId)} is on a usage limit, so this item started on ${ModelGuide.accountName(null, selection.instanceId)}.`.slice(
                        0,
                        1000,
                      ),
                  },
            refusal: null,
          };
        refusal ??= refused;
      }
      return { chosen: null, refusal };
    });

  /**
   * Whether a parked item would still be refused if it started now, read the way `start` picks
   * its account (another account with the same model, the fallback it names, the other Claude
   * account in a Claude-only lane). Any refusal, and a quota that cannot be read, counts as held.
   */
  const providerHeld: DirectorDispatch["Service"]["providerHeld"] = (item) =>
    Option.isNone(routing)
      ? Effect.succeed(true)
      : runTarget(item).pipe(
          Effect.flatMap(({ chosen }) =>
            isClaudeOnlyLane(item.laneAgentId)
              ? claudeOnlyStart(chosen).pipe(Effect.map((start) => start.chosen === null))
              : routing.value
                  .admitTurn({
                    instanceId: chosen.selection.instanceId,
                    model: chosen.selection.model,
                    startedByUser: false,
                  })
                  .pipe(Effect.map((refusal) => refusal !== null)),
          ),
          Effect.catchCause(() => Effect.succeed(true)),
        );

  const start = (item: KernelItem, attempt: number, standingRules?: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const { agent, current, chosen: picked } = yield* runTarget(item);
      // Check the chosen account before launching a worker thread or sending a turn. A
      // Claude-only lane tries the other Claude account (same model) when its pick is held;
      // every other lane checks the selected account directly after `scheduledRunAccount` has
      // already had its chance to fail over. When refused, nothing is sent and the item parks
      // cleanly on `provider_limit`.
      let chosen = picked;
      if (isClaudeOnlyLane(item.laneAgentId)) {
        const admitted = yield* claudeOnlyStart(picked);
        if (admitted.chosen === null)
          return yield* new DirectorDispatchError({
            reason: admitted.refusal?.message ?? "Every Claude account is on a usage limit.",
            providerLimit: true,
            resetAt: admitted.refusal?.resetAt ?? null,
          });
        chosen = admitted.chosen;
      } else if (Option.isSome(routing)) {
        const refused = yield* routing.value.admitTurn({
          instanceId: picked.selection.instanceId,
          model: picked.selection.model,
          startedByUser: false,
        });
        if (refused !== null)
          return yield* new DirectorDispatchError({
            reason: refused.message,
            providerLimit: true,
            resetAt: refused.resetAt ?? null,
          });
      }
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
        .pipe(Effect.mapError(() => fail("Could not attach the worker to its agent.")));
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
      const sent = yield* threads
        .sendToThread({
          projectId: input.projectId ?? shell.projectId,
          commandId: CommandId.make(`director:${input.key}`),
          threadId: input.threadId,
          messageId: MessageId.make(`director-item:${input.key}`),
          text: input.text,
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
  const plannerThread = (agent: WorkspaceAgent, primaryThreadId: string) =>
    Effect.gen(function* () {
      const shell = yield* threads
        .getThreadShell(ThreadId.make(primaryThreadId))
        .pipe(Effect.mapError(() => fail("Could not read the Director's conversation.")));
      if (shell === null) return null;
      const baseModel = agent.profile.modelSelection ?? shell.modelSelection;
      const currentGuide = Option.isSome(guide) ? yield* guide.value.current : null;
      const plannerFallback = ModelGuide.fallbackForSelection(
        currentGuide,
        baseModel,
        agent.profile.id,
      );
      const moved = Option.isSome(routing)
        ? yield* routing.value
            .scheduledRunAccount({
              current: baseModel,
              ...(plannerFallback !== null ? { fallback: plannerFallback } : {}),
              what: "the Director planner",
              onlyWhenHeld: true,
            })
            .pipe(Effect.orElseSucceed(() => null))
        : null;
      const model =
        moved !== null &&
        (!isClaudeOnlyLane(agent.profile.id) || isClaudeAccount(moved.selection.instanceId))
          ? moved.selection
          : baseModel;
      const threadId = ThreadId.make(`director-planner:${agent.profile.id}:${model.instanceId}`);
      if (
        (yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null))) === null
      ) {
        const current = yield* settings.getSettings.pipe(
          Effect.mapError(() => fail("Could not read the server settings.")),
        );
        yield* launcher
          .launch({
            commandId: CommandId.make(
              `director:planner-thread:${agent.profile.id}:${model.instanceId}`,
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

  // One planner ask at a time: the first may move the Director to a new conversation, and asks
  // made at the same moment (several new outcomes at once) must read the agent after that move,
  // or their saves conflict and the asks are lost.
  const askPlanner: DirectorDispatch["Service"]["askPlanner"] = (input) =>
    Effect.gen(function* () {
      const agent = yield* readyAgent(input.directorAgentId);
      if (!agent.primaryThreadId) return false;
      const target = yield* plannerThread(agent, agent.primaryThreadId);
      if (target === null) return false;
      yield* threads
        .sendToThread({
          projectId: target.shell.projectId,
          commandId: CommandId.make(`director:planner:${input.key}`),
          threadId: target.shell.id,
          messageId: MessageId.make(`${DIRECTOR_PLANNER_MESSAGE_PREFIX}${input.key}`),
          text: input.text,
          attachments: [],
          modelSelection: target.model,
          // Background work never steers a conversation Owner may be in.
          mode: "queue",
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(Effect.mapError((error) => fail(`The planner turn did not start: ${error.message}`)));
      return true;
    }).pipe(plannerLock.withPermits(1));

  return DirectorDispatch.of({ start, note, interrupt, providerHeld, askPlanner });
});

export const layer = Layer.effect(DirectorDispatch, make);
