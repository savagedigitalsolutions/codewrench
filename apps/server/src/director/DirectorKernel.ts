import {
  ProviderInstanceId,
  RunId,
  type DirectorItemId,
  type DirectorStopSecondRead,
  type DirectorKernelMode,
  type Director2Settings,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { hostMemoryUsedPercent } from "../orchestration-v2/RunAdmission.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as UsageService from "../usage/UsageService.ts";
import {
  HEARTBEAT_MS,
  PROVIDER_HOLD_RECHECK_MS,
  MAX_WAIT_NOTES,
  decide,
  describeAction,
  providerWait,
  secondReadsDue,
  type DirectorAction,
  type DirectorWake,
  type KernelItem,
  type KernelState,
  type PendingEvidence,
  type PlannerReason,
  type RunOutcome,
} from "./DirectorDecide.ts";
import * as DirectorDispatch from "./DirectorDispatch.ts";
import * as DirectorStore from "./DirectorStore.ts";
import * as ModelGuide from "./ModelGuide.ts";
import {
  activeStandingRuleTextsFor,
  activeStandingRulesFor,
  itemStopChecks,
  stopRuleWords,
  stopSecondReadOn,
  stopTextHash,
} from "./DirectorPolicy.ts";
import { estimateRunCostUsd } from "./runCost.ts";
import * as Evidence from "./Evidence.ts";

/**
 * The single fiber that runs `decide`. It wakes on board changes, run and evidence reports, and a
 * 5-minute heartbeat.
 * - `director2.shadow` on: writes what it would do to the timeline, once per change, and touches
 *   nothing else. Shadow wins over `enabled`, so turning shadow off is the step to live.
 * - `director2.enabled` on and `shadow` off: persists each decision, then acts on it (start a
 *   run, stop a stalled one, check evidence, ask the planner).
 */
export class DirectorKernel extends Context.Service<
  DirectorKernel,
  {
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    /** Hands the kernel a fact: a run finished, a worker reported done, evidence was checked. */
    readonly wake: (wake: DirectorWake) => Effect.Effect<void>;
    /** Runs one decision now and returns its actions. Live side effects run in the background. */
    readonly step: (wake: DirectorWake) => Effect.Effect<ReadonlyArray<DirectorAction>>;
    /**
     * Waits for every side effect in flight and decides on the wakes they queued, until nothing
     * is left. For tests and diagnostics; the running kernel drains on its own.
     */
    readonly settle: Effect.Effect<void>;
  }
>()("t3/director/DirectorKernel") {}

/** Fallback review model when neither ModelGuide nor ServerSettings names one. */
const DEFAULT_SECOND_READ_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-fable-5-2",
};
const sameModelSelection = (a: ModelSelection, b: ModelSelection): boolean =>
  a.instanceId === b.instanceId && a.model === b.model;
const SECOND_READ_TIMEOUT = "3 minutes";
/** Second reads in flight at once; each is one review-model call. */
const SECOND_READS_AT_ONCE = 2;

const modeFromSettings = (settings: Director2Settings): DirectorKernelMode =>
  settings.shadow ? "shadow" : settings.enabled ? "live" : "off";

/**
 * What the planner may do in suggest mode: propose. Everything it adds stays a suggestion until
 * Owner presses Do it, so without these turns an outcome would never gain anything to approve.
 */
const isProposalAsk = (action: DirectorAction) =>
  action.type === "planner" &&
  (action.reason === "initiative_breakdown" || action.reason === "needs_lane");

/** Provider activity renews a lease at most this often, so a chatty run writes little. */
const PROGRESS_THROTTLE_MS = 60_000;

/** Shadow repeats the same decision every wake, since nothing changes; log each one once. */
const shadowKey = (action: DirectorAction) =>
  `${"itemId" in action && action.itemId !== null ? action.itemId : action.type === "planner" ? action.initiativeId : "board"}:${action.type}`;
const shadowSignature = (action: DirectorAction) => {
  switch (action.type) {
    case "dispatch":
      return action.laneAgentId;
    case "hold":
    case "board_hold":
    case "planner":
    case "interrupt":
      return String(action.reason);
    case "escalate":
      return action.question;
    case "requeue":
      return action.error;
    case "keep_waiting":
      return String(action.note);
    case "complete":
      return action.detail;
    case "charge":
      return String(action.usd);
    case "verify":
    case "renew":
      return "";
  }
};

/** Turn items that mean the worker is doing something even when it prints nothing. */
const WORKING_ITEM_TYPES: ReadonlySet<string> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
]);

const runOutcome = (status: string): RunOutcome | null =>
  status === "completed"
    ? "completed"
    : status === "interrupted" || status === "cancelled"
      ? "interrupted"
      : status === "failed" || status === "rolled_back"
        ? "failed"
        : null;

/**
 * What the board says about a failed run, read from its conversation. A zero-spend usage
 * refusal gets the account and reset explanation. Other failures keep the provider's error.
 */
export const failedRunDetail = (
  shell: {
    readonly modelSelection: { readonly instanceId: string };
    readonly lastError?: string | null | undefined;
    readonly lastErrorClass?: string | null | undefined;
    readonly usageLimitResetAt?: string | null | undefined;
  } | null,
  costUsd: number,
): string | null => {
  if (shell === null) return null;
  if (shell.lastErrorClass === "usage_limit" && costUsd === 0)
    return `The run stopped at once without doing any work: the account it runs on (${shell.modelSelection.instanceId}) is on a usage hold${shell.usageLimitResetAt ? ` until ${shell.usageLimitResetAt}` : ""}. It waits for the reset, or runs on another account if its agent's model is moved there.`;
  const error = shell.lastError?.trim();
  if (!error) return null;
  return `The run failed: ${error.length > 300 ? `${error.slice(0, 299)}…` : error}`;
};

/** What a failed run's wake carries beyond its status: the text, the failure class and the reset. */
export const failedRunInfo = (
  shell: Parameters<typeof failedRunDetail>[0],
  costUsd: number,
): {
  readonly detail?: string;
  readonly failureClass?: string;
  readonly resetAt?: string;
} => {
  const detail = failedRunDetail(shell, costUsd);
  return {
    ...(detail === null ? {} : { detail }),
    ...(shell?.lastErrorClass ? { failureClass: shell.lastErrorClass } : {}),
    ...(shell?.usageLimitResetAt ? { resetAt: shell.usageLimitResetAt } : {}),
  };
};

/** A comparable form of an item's acceptance lines, so a correction is noticed. */
const acceptanceKey = (acceptance: KernelItem["acceptance"]) =>
  acceptance
    .map((spec) =>
      Object.entries(spec)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join("\u0001"),
    )
    .join("\u0002");

const PLANNER_ASK: Record<PlannerReason, string> = {
  initiative_breakdown:
    "This outcome has no work yet. Break it into items, each with one agent and checkable evidence. Add them with item_create, each with its jobKind (planning, build, review, copy, research or sweep) so the model guide picks its model.",
  item_failed_final: "This item used its last attempt.",
  dependency_failed: "This item depends on work that did not finish.",
  evidence_blocked: "This item's evidence is blocked.",
  director_triage:
    "A worker asked a question on this item. Inspect it first before involving Owner.",
  director_review:
    "This internal item finished without an automated acceptance check. Inspect the worker's output and approve, revise, or escalate.",
  item_failed_twice:
    "This item failed twice. Decide whether to change its spec, reassign it, split it, or ask Owner.",
  evidence_ambiguous:
    "The evidence for this item could not be checked automatically. Judge whether it is done, or ask Owner.",
  needs_lane: "This item has no agent. Assign the best-suited agent on the team.",
};

const make = Effect.gen(function* () {
  const store = yield* DirectorStore.DirectorStore;
  const settings = yield* ServerSettingsService;
  const host = yield* HostResources.HostResources;
  const dispatch = yield* DirectorDispatch.DirectorDispatch;
  const evidence = yield* Evidence.Evidence;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const usage = yield* Effect.serviceOption(UsageService.UsageService);
  const textGeneration = yield* Effect.serviceOption(TextGeneration.TextGeneration);
  const modelGuide = yield* Effect.serviceOption(ModelGuide.ModelGuide);
  const routing = yield* Effect.serviceOption(RoutingService.RoutingService);
  const wakes = yield* Queue.unbounded<DirectorWake>();
  const mode = yield* Ref.make<DirectorKernelMode>("off");
  // What shadow mode already recorded, rebuilt from the timeline when shadow mode starts.
  const shadowLog = new Map<string, string>();
  let shadowSeeded = false;
  const seedShadowLog = store.shadowSignatures.pipe(
    Effect.map((saved) => {
      shadowLog.clear();
      for (const [key, signature] of saved) shadowLog.set(key, signature);
      shadowSeeded = true;
    }),
  );
  /** Worker conversations of running items, so provider events find their item. */
  const tracked = new Map<
    ThreadId,
    { readonly itemId: DirectorItemId; runId: string | null; step?: string }
  >();
  const lastProgress = new Map<DirectorItemId, number>();
  const checking = new Set<DirectorItemId>();
  /**
   * The last pending evidence read per verifying item, so a wait is visible on the timeline once
   * (again only when what was read changes) and the 24 hour question can say what was read.
   */
  const pendingEvidence = new Map<DirectorItemId, PendingEvidence>();
  /**
   * Items whose last run ended while the worker's own work was still pending (a background task
   * or watcher, or no evidence_submit yet). Read once by the evidence check that follows.
   */
  const endedWaiting = new Map<DirectorItemId, boolean>();
  /** Keep-waiting notes sent per item, for its current attempt only. */
  const notesSent = new Map<DirectorItemId, { readonly attempt: number; readonly count: number }>();
  /** When each item parked on a usage hold last had its hold read, for the once-a-minute limit. */
  const holdCheckedAt = new Map<DirectorItemId, number>();
  /** The acceptance each verifying item was last checked against, so a correction re-checks. */
  const checkedAcceptance = new Map<DirectorItemId, string>();
  /** The last ambiguous verdict per item, so a repeat neither wakes the kernel nor is logged. */
  const lastAmbiguous = new Map<DirectorItemId, string>();
  let lastRecheck = 0;
  // Side effects outlive the step that decided them; they run in the kernel's own scope.
  const effects = yield* FiberSet.make();
  const background = <A, E>(effect: Effect.Effect<A, E>) =>
    FiberSet.run(
      effects,
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Director kernel effect failed", Cause.pretty(cause)),
        ),
      ),
    ).pipe(Effect.asVoid);
  const offer = (wake: DirectorWake) => Queue.offer(wakes, wake).pipe(Effect.asVoid);

  /** Items whose second read is in flight, so a wake meanwhile starts no second call. */
  const reading = new Set<DirectorItemId>();
  /** Second reads made since the server started; they are not charged to the daily budget. */
  let secondReadsMade = 0;
  /**
   * One second read of a flagged item: the review model's verdict, or `stop` when it may not be
   * read now (`skipped`: the budget is spent, or an urgent job found no free slot), no review
   * model is reachable, or the call fails, times out or answers out of shape. Stored against the
   * item's text hash, so the same text is never read twice.
   */
  const resolveSecondReadModel = Effect.gen(function* () {
    const guide = Option.isSome(modelGuide) ? yield* modelGuide.value.current : null;
    const guidePick =
      guide === null
        ? null
        : ModelGuide.resolveItemModel({ guide, jobKind: "review", pinned: null });
    const currentSettings = yield* settings.getSettings;
    const configuredTextGen = currentSettings.textGenerationModelSelection?.model.trim()
      ? currentSettings.textGenerationModelSelection
      : null;

    const primary: ModelSelection =
      guidePick?.selection ?? configuredTextGen ?? DEFAULT_SECOND_READ_MODEL;
    const explicitFallback: ModelSelection | null =
      guidePick?.fallback ?? ModelGuide.fallbackForSelection(guide, primary);
    const failoverFallback: ModelSelection | null =
      explicitFallback ??
      (configuredTextGen !== null && !sameModelSelection(configuredTextGen, primary)
        ? configuredTextGen
        : !sameModelSelection(DEFAULT_SECOND_READ_MODEL, primary)
          ? DEFAULT_SECOND_READ_MODEL
          : null);

    const moved = Option.isSome(routing)
      ? yield* routing.value
          .scheduledRunAccount({
            current: primary,
            fallback: failoverFallback,
            what: "the stop-check second read",
            onlyWhenHeld: true,
          })
          .pipe(Effect.orElseSucceed(() => null))
      : null;

    const selected = moved?.selection ?? primary;
    const retryFallback =
      explicitFallback !== null && !sameModelSelection(explicitFallback, selected)
        ? explicitFallback
        : null;
    return { selected, retryFallback };
  });

  const secondRead = (
    item: KernelItem,
    skipped: string | null,
    standingRules: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      const stops = itemStopChecks(item);
      if (stops.length === 0) return;
      const matches = stops.map((stop) => ({ rule: stopRuleWords(stop), evidence: stop.evidence }));
      const rule = [...new Set(matches.map((match) => match.rule))].join("; ");
      const evidence = matches.map((match) => match.evidence).join(" | ");
      const failed = (reason: string) => ({ verdict: "stop" as const, reason });
      const review = Option.getOrUndefined(textGeneration)?.reviewStopCheck;
      const { selected, retryFallback } = yield* resolveSecondReadModel;
      let usedModel = selected.model;
      const runReview = (selection: ModelSelection) =>
        review!({
          cwd: process.cwd(),
          title: item.title,
          spec: item.spec,
          matches,
          ...(standingRules.length > 0 ? { standingRules } : {}),
          modelSelection: selection,
        }).pipe(
          Effect.timeoutOrElse({
            duration: SECOND_READ_TIMEOUT,
            orElse: () => Effect.succeed(failed("The second read took too long.")),
          }),
        );
      const verdict =
        skipped !== null
          ? failed(skipped)
          : review === undefined
            ? failed("No review model is available on this server.")
            : yield* runReview(selected).pipe(
                Effect.catchCause((primaryCause) =>
                  retryFallback === null
                    ? Effect.logWarning(
                        "Director second read failed",
                        Cause.pretty(primaryCause),
                      ).pipe(
                        Effect.as(failed("The second read failed, so the job waits for Owner.")),
                      )
                    : Effect.logWarning(
                        "Director second read primary model failed; trying fallback",
                        {
                          primary: selected.model,
                          fallback: retryFallback.model,
                          cause: Cause.pretty(primaryCause),
                        },
                      ).pipe(
                        Effect.andThen(
                          Effect.sync(() => {
                            usedModel = retryFallback.model;
                          }),
                        ),
                        Effect.andThen(runReview(retryFallback)),
                        Effect.catchCause((fallbackCause) =>
                          Effect.logWarning(
                            "Director second read fallback failed",
                            Cause.pretty(fallbackCause),
                          ).pipe(
                            Effect.as(
                              failed("The second read failed, so the job waits for Owner."),
                            ),
                          ),
                        ),
                      ),
                ),
              );
      const read: DirectorStopSecondRead = {
        verdict: verdict.verdict,
        rule,
        evidence: evidence.slice(0, 400),
        reason: verdict.reason.slice(0, 600),
        model: usedModel,
        textHash: stopTextHash(item, standingRules),
        at: DateTime.formatIso(yield* DateTime.now),
      };
      if (skipped === null && review !== undefined) {
        secondReadsMade += 1;
        yield* Effect.logInfo("Director second read", {
          itemId: item.id,
          verdict: read.verdict,
          secondReadsSinceStart: secondReadsMade,
        });
      }
      yield* store.recordStopSecondRead({ itemId: item.id, read });
    }).pipe(
      // Free the slot before the wake, so the wake can start the next waiting read.
      Effect.ensuring(
        Effect.sync(() => reading.delete(item.id)).pipe(Effect.andThen(offer({ type: "changed" }))),
      ),
    );

  /**
   * Starts the second reads the board is waiting on, urgent first and then in dispatch order,
   * each once and at most `SECOND_READS_AT_ONCE` at a time; the rest start on a later wake. An
   * urgent job that finds no free slot is not left behind a backlog: it stops for Owner at once.
   */
  const startSecondReads = (state: KernelState) => {
    const due = secondReadsDue(state).filter((item) => !reading.has(item.id));
    const slots = Math.max(0, SECOND_READS_AT_ONCE - reading.size);
    const budgetSpent =
      state.limits.dailyBudgetUsd !== null && state.spentTodayUsd >= state.limits.dailyBudgetUsd;
    const starts: ReadonlyArray<readonly [KernelItem, string | null]> = [
      ...due
        .slice(0, slots)
        .map(
          (item) =>
            [
              item,
              budgetSpent ? "Today's budget is used up, so no second read was made." : null,
            ] as const,
        ),
      ...due
        .slice(slots)
        .filter((item) => item.priority === "urgent")
        .map(
          (item) =>
            [
              item,
              "Every second-read slot was busy, so this urgent job goes to Owner at once.",
            ] as const,
        ),
    ];
    return Effect.forEach(
      starts,
      ([item, skipped]) =>
        Effect.sync(() => reading.add(item.id)).pipe(
          Effect.andThen(
            background(
              secondRead(
                item,
                skipped,
                activeStandingRuleTextsFor(state.standingRules ?? [], item.laneAgentId),
              ),
            ),
          ),
        ),
      { discard: true },
    );
  };

  const titleOf = (state: KernelState, action: DirectorAction) =>
    "itemId" in action && action.itemId !== null
      ? (state.items.find((item) => item.id === action.itemId)?.title ?? null)
      : null;

  const logShadow = (state: KernelState, actions: ReadonlyArray<DirectorAction>) =>
    Effect.forEach(
      actions,
      (action) => {
        if (action.type === "renew") return Effect.void;
        const key = shadowKey(action);
        const signature = shadowSignature(action);
        if (shadowLog.get(key) === signature) return Effect.void;
        shadowLog.set(key, signature);
        const target = "itemId" in action && action.itemId !== null ? action.itemId : null;
        return store.appendEvent({
          kind: `shadow.${action.type}`,
          actor: "kernel",
          summary: `Would: ${describeAction(action, titleOf(state, action))}`,
          itemId: target,
          initiativeId:
            action.type === "planner"
              ? action.initiativeId
              : (state.items.find((item) => item.id === target)?.initiativeId ?? null),
          laneAgentId: action.type === "dispatch" ? action.laneAgentId : null,
          detail: { action, shadowKey: key, shadowSignature: signature },
        });
      },
      { discard: true },
    );

  const runCostUsd = estimateRunCostUsd(threads, usage);

  const plannerText = (
    state: KernelState,
    action: Extract<DirectorAction, { type: "planner" }>,
    current: DirectorKernelMode,
  ) => {
    const item =
      action.itemId === null ? undefined : state.items.find((i) => i.id === action.itemId);
    const error = action.handoff ? action.handoff.error : item?.lastError;
    const activeRules =
      item?.laneAgentId != null
        ? activeStandingRulesFor(state.standingRules ?? [], item.laneAgentId)
        : (state.standingRules ?? []).filter((rule) => rule.active);
    const standingRuleLines = activeRules.map((rule) =>
      rule.scope === "lane" && rule.laneAgentId
        ? `- [${rule.laneAgentId}] ${rule.ruleText}`
        : `- [board] ${rule.ruleText}`,
    );
    return [
      `Director kernel: ${PLANNER_ASK[action.reason]}`,
      ...(action.handoff?.reason === "director_triage"
        ? [
            "Chief-of-Staff Triage Protocol: First call item_inspect on this item (and search KB/codebase if needed) to see the worker's transcript, events, check-ins, and standing rules.",
            "- If you can answer from standing rules, KB, codebase, or operational judgment (and it is NOT an ironclad hard stop), call item_answer directly so the worker keeps moving without interrupting Owner.",
            "- If it is obsolete or duplicate, close it with item_close and a clear note. If it needs a spec/lane/model fix, use item_update or item_assign.",
            "- ONLY if it genuinely requires the owner's executive judgment or an ironclad hard stop, call item_escalate_to_owner with a plain question, your clear recommendation, what you already checked, and 2-4 short choices.",
          ]
        : action.handoff?.reason === "director_review"
          ? [
              "Completion Review Protocol: First call item_inspect on this item to review the worker's summary and transcript.",
              "- If the internal work is complete and solid (and not a hard stop), call item_answer with decision='approve' to mark it done without bothering Owner.",
              "- If it needs revision or verifiable acceptance checks, use item_update or item_answer with feedback to send it back to the worker.",
              "- Only call item_escalate_to_owner if the owner's judgment is genuinely required.",
            ]
          : action.handoff
            ? [
                "The item is parked. Call item_inspect first to see why it stopped. Use item_update to change the work or its model, or item_assign to hand it off with a fresh attempt budget. You can file replacement work and close the original with item_close and a note. Use item_escalate_to_owner only for a real owner decision, with your recommendation.",
              ]
            : []),
      ...(item
        ? [
            "",
            `Item ${item.id}: "${item.title}" (state ${action.handoff ? "queued for Director review" : item.state}, attempt ${item.attempts} of ${item.maxAttempts}, agent ${item.laneAgentId ?? "none"}).`,
            item.spec,
            ...(item.question ? [`Worker's question: ${item.question}`] : []),
            ...(item.questionChoices && item.questionChoices.length > 0
              ? [`Worker's choices: ${item.questionChoices.join(" | ")}`]
              : []),
            ...(error && error !== item.question ? [`Last problem: ${error}`] : []),
          ]
        : []),
      ...(action.initiativeId ? ["", `Outcome ${action.initiativeId}.`] : []),
      ...(standingRuleLines.length > 0
        ? [
            "",
            "Standing rules approved by Owner (apply these preferences instead of re-asking Owner; ironclad hard-stop rules below still apply):",
            ...standingRuleLines,
          ]
        : []),
      "",
      "You are the Director: you plan and hand work to the agents on the team, and the kernel starts and checks it. Read board_status first, then use the Director board tools. This request is yours to act on, whatever your older profile text says about adopted responsibilities or not creating work.",
      ...(current === "shadow"
        ? [
            "The board is in suggest mode: what you add waits for Owner to press Do it, so propose freely and start nothing yourself.",
          ]
        : []),
      "Never send client messages, buy, delete data or change pricing; those go to Owner.",
    ].join("\n");
  };

  const notesFor = (item: KernelItem) => {
    const entry = notesSent.get(item.id);
    return entry !== undefined && entry.attempt === item.attempts ? entry.count : 0;
  };

  const verify = (item: KernelItem) =>
    checking.has(item.id)
      ? Effect.void
      : Effect.gen(function* () {
          checking.add(item.id);
          const workerWaiting = endedWaiting.get(item.id) === true;
          endedWaiting.delete(item.id);
          const acceptance = acceptanceKey(item.acceptance);
          checkedAcceptance.set(item.id, acceptance);
          const result = yield* evidence
            .check({ acceptance: item.acceptance, projectId: item.projectId })
            .pipe(Effect.ensuring(Effect.sync(() => checking.delete(item.id))));
          // Pending (checks running, a site not answering) is tried again on a later heartbeat.
          if (result.verdict === "pending") {
            const previous = pendingEvidence.get(item.id);
            pendingEvidence.set(item.id, {
              detail: result.detail,
              pullRequestOpen: result.pullRequestOpen === true,
            });
            if (previous?.detail === result.detail) return;
            yield* store
              .appendEvent({
                kind: "item.evidence_pending",
                actor: "kernel",
                summary: `Evidence not settled yet: ${result.detail}`,
                itemId: item.id,
                initiativeId: item.initiativeId,
                laneAgentId: item.laneAgentId,
                detail: { detail: result.detail, pullRequestOpen: result.pullRequestOpen === true },
              })
              .pipe(Effect.ignore);
            return;
          }
          pendingEvidence.delete(item.id);
          // An unclear line asks the planner once; read again with the same answer, it is not
          // news, so it neither wakes the kernel nor lands on the timeline again.
          if (result.verdict === "ambiguous") {
            const signature = `${acceptance}\n${result.detail}`;
            if (lastAmbiguous.get(item.id) === signature) return;
            lastAmbiguous.set(item.id, signature);
            yield* store
              .appendEvent({
                kind: "item.evidence_ambiguous",
                actor: "kernel",
                summary: `Evidence could not be checked: ${result.detail}`,
                itemId: item.id,
                initiativeId: item.initiativeId,
                laneAgentId: item.laneAgentId,
                detail: { detail: result.detail },
              })
              .pipe(Effect.ignore);
          } else lastAmbiguous.delete(item.id);
          yield* offer({
            type: "evidence_result",
            itemId: item.id,
            verdict: result.verdict,
            detail: result.detail,
            ...(workerWaiting ? { workerWaiting, notesSent: notesFor(item) } : {}),
          });
        });

  /**
   * Whether a worker's turn ended with its own work still pending: a background task or watcher
   * in its conversation, or no evidence_submit in this attempt. Unreadable counts as not waiting,
   * so the plain failure path stays as it was.
   */
  const workerStillWaiting = (threadId: ThreadId, itemId: DirectorItemId) =>
    Effect.gen(function* () {
      const records = yield* threads.getThreadRecords(threadId, ["providerThreads"]);
      if (
        records.providerThreads.some((thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0)
      )
        return true;
      const page = yield* store.eventsPage({ itemId, limit: 50 });
      // Newest first: a report before the attempt's dispatch is from this attempt.
      for (const event of page.events) {
        if (event.kind === "item.reported") return false;
        if (event.kind === "item.dispatch") return true;
      }
      return true;
    }).pipe(Effect.orElseSucceed(() => false));

  /** Notes, before a completed run is reported, whether its worker stopped too early. */
  const noteEnded = (threadId: ThreadId, itemId: DirectorItemId, outcome: RunOutcome) =>
    outcome !== "completed"
      ? Effect.sync(() => endedWaiting.delete(itemId))
      : workerStillWaiting(threadId, itemId).pipe(
          Effect.tap((waiting) => Effect.sync(() => endedWaiting.set(itemId, waiting))),
        );

  const waitNote = (item: KernelItem, note: number, detail: string) =>
    [
      `The board checked your evidence when your turn ended, and it does not pass yet: ${detail}`,
      "",
      "Your turn ended while your own work was still pending (a background command or watcher, or no evidence_submit yet). Ending a turn does not wait for a watcher, and the board does not wake you when one finishes.",
      "Keep working in the foreground now: run the remaining wait as a foreground command with a long timeout writing to a log, and if it has not ended, block on that log, for example `timeout 570 tail -n +1 -f <log> | grep -m1 '^EXIT'`, until it ends. Then make sure the evidence is in place, call evidence_submit, and end your turn.",
      `This is note ${note} of ${MAX_WAIT_NOTES} for attempt ${item.attempts}; after the last one a failing check counts as a failed attempt.`,
    ].join("\n");

  /**
   * Of the items waiting on a provider usage hold, those the hold no longer stops: it was lifted
   * or narrowed to other models, or the item's model moved to an account without one. Threads
   * re-read the quota on every turn; a parked item has no turn, so it is read here on each wake.
   */
  const providerHoldLifted = (state: KernelState, now: number) => {
    const waiting = state.items.filter((item) => providerWait(item, now));
    for (const id of holdCheckedAt.keys())
      if (!waiting.some((item) => item.id === id)) holdCheckedAt.delete(id);
    // A burst of board changes wakes the kernel many times a minute; each item's hold is read
    // at most once a minute, and the 5-minute heartbeat reads it on a quiet board.
    const due = waiting.filter(
      (item) => now - (holdCheckedAt.get(item.id) ?? -Infinity) >= PROVIDER_HOLD_RECHECK_MS,
    );
    return Effect.forEach(due, (item) =>
      Effect.sync(() => holdCheckedAt.set(item.id, now)).pipe(
        Effect.andThen(dispatch.providerHeld(item)),
        Effect.map((held) => (held ? null : item.id)),
      ),
    ).pipe(Effect.map((ids) => new Set(ids.filter((id) => id !== null))));
  };

  /**
   * Of the running items whose lease has run out, those whose worker still has a command, tool
   * call or background task in progress, or whose run has not begun because the cap on runs at
   * once is holding it for a free slot. Only read when the watchdog is about to act.
   */
  const busyItems = (state: KernelState, now: number) =>
    Effect.forEach(
      state.items.filter(
        (item) =>
          item.state === "running" &&
          item.leaseExpiresAt != null &&
          Date.parse(item.leaseExpiresAt) <= now,
      ),
      (item) => {
        if (item.threadId == null || item.runId == null) return Effect.succeed(null);
        return threads
          .getThreadRecords(item.threadId, ["runs", "turnItems", "providerThreads"], {
            runIds: [RunId.make(item.runId)],
            turnItemRunId: RunId.make(item.runId),
            turnItemStatuses: ["running"],
          })
          .pipe(
            Effect.map((records) =>
              // Held for a slot: silent because it has not started, not because it stalled.
              records.runs.some(
                (run) =>
                  run.id === item.runId &&
                  run.status === "starting" &&
                  run.admissionHoldReason !== undefined,
              ) ||
              records.turnItems.some((turnItem) => WORKING_ITEM_TYPES.has(turnItem.type)) ||
              records.providerThreads.some(
                (thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0,
              )
                ? item.id
                : null,
            ),
            // An unreadable thread is treated as quiet, as before.
            Effect.catchCause(() => Effect.succeed(null)),
          );
      },
    ).pipe(Effect.map((ids) => new Set(ids.filter((value) => value !== null))));

  /** Why a failed run failed, from its conversation; empty (today's status-only wake) otherwise. */
  const failureInfo = (threadId: ThreadId, outcome: RunOutcome, costUsd: number) =>
    outcome !== "failed"
      ? Effect.succeed({})
      : threads.getThreadShell(threadId).pipe(
          Effect.map((shell) => failedRunInfo(shell, costUsd)),
          Effect.orElseSucceed(() => ({})),
        );

  /** Reports a run that already ended, read from the thread rather than its event. */
  const reconcileRun = (threadId: ThreadId, itemId: DirectorItemId, runId: string) =>
    Effect.gen(function* () {
      const records = yield* threads.getThreadRecords(threadId, ["runs"]);
      const run = records.runs.find((candidate) => candidate.id === runId);
      const outcome = run === undefined ? null : runOutcome(run.status);
      if (outcome === null) return;
      tracked.delete(threadId);
      const costUsd = yield* runCostUsd(threadId, runId);
      const failure = yield* failureInfo(threadId, outcome, costUsd);
      yield* noteEnded(threadId, itemId, outcome);
      yield* offer({ type: "run_finished", itemId, runId, outcome, ...failure, costUsd });
    }).pipe(Effect.ignore);

  /** Acts on decisions already persisted. Each effect reports back by waking the kernel. */
  const perform = (state: KernelState, actions: ReadonlyArray<DirectorAction>) =>
    Effect.forEach(
      actions,
      (action) => {
        const item =
          "itemId" in action && action.itemId !== null
            ? state.items.find((candidate) => candidate.id === action.itemId)
            : undefined;
        switch (action.type) {
          case "dispatch": {
            if (item === undefined) return Effect.void;
            const dispatchRules = activeStandingRuleTextsFor(
              state.standingRules ?? [],
              action.laneAgentId,
            );
            return background(
              (dispatchRules.length > 0
                ? dispatch.start(
                    { ...item, laneAgentId: action.laneAgentId },
                    action.attempt,
                    dispatchRules,
                  )
                : dispatch.start({ ...item, laneAgentId: action.laneAgentId }, action.attempt)
              ).pipe(
                Effect.tap((run) =>
                  Effect.sync(() =>
                    tracked.set(run.threadId, { itemId: item.id, runId: run.runId }),
                  ),
                ),
                Effect.flatMap((run) => store.attachRun({ itemId: item.id, ...run })),
                Effect.catchTag("DirectorDispatchError", (error) =>
                  offer({
                    type: "dispatch_failed",
                    itemId: item.id,
                    detail: error.reason,
                    ...(error.providerLimit === true
                      ? { providerLimit: true, resetAt: error.resetAt ?? null }
                      : {}),
                  }),
                ),
              ),
            );
          }
          case "interrupt":
            if (item?.threadId == null) return Effect.void;
            return background(
              dispatch.interrupt({
                itemId: item.id,
                threadId: item.threadId,
                runId: action.runId,
                projectId: item.projectId,
                reason: `Director watchdog: ${action.reason}`,
              }),
            );
          case "verify":
            return item === undefined ? Effect.void : background(verify(item));
          case "keep_waiting": {
            if (item?.threadId == null) return Effect.void;
            const threadId = item.threadId;
            notesSent.set(item.id, { attempt: item.attempts, count: action.note });
            const moved = threadId.split(":on:")[1];
            const key = `${item.id}:${DirectorDispatch.directorRunKey(item, item.attempts)}:wait-${action.note}${moved ? `:${moved}` : ""}`;
            return background(
              dispatch
                .note({
                  itemId: item.id,
                  threadId,
                  projectId: item.projectId,
                  key,
                  text: waitNote(item, action.note, action.detail),
                })
                .pipe(
                  Effect.tap((run) =>
                    Effect.sync(() => tracked.set(threadId, { itemId: item.id, runId: run.runId })),
                  ),
                  Effect.flatMap((run) =>
                    store.attachRun({ itemId: item.id, threadId, runId: run.runId }),
                  ),
                  Effect.catchTag("DirectorDispatchError", (error) =>
                    offer({ type: "dispatch_failed", itemId: item.id, detail: error.reason }),
                  ),
                ),
            );
          }
          case "planner":
            return background(
              Effect.gen(function* () {
                const { directorAgentId } = yield* store.board;
                const current = yield* Ref.get(mode);
                const asked =
                  directorAgentId === null
                    ? false
                    : yield* dispatch.askPlanner({
                        directorAgentId,
                        key: `${action.reason}:${action.itemId ?? action.initiativeId}:${DateTime.toEpochMillis(yield* DateTime.now)}`,
                        text: plannerText(state, action, current),
                      });
                if (!asked)
                  yield* store.appendEvent({
                    kind: "planner.unavailable",
                    actor: "kernel",
                    summary:
                      "No Director agent conversation to ask. Choose the Director agent, or answer this on the board.",
                    itemId: action.itemId,
                    initiativeId: action.initiativeId,
                  });
              }),
            );
          default:
            return Effect.void;
        }
      },
      { discard: true },
    );

  const step = (wake: DirectorWake) =>
    Effect.gen(function* () {
      const director2 = yield* settings.getSettings.pipe(Effect.map((value) => value.director2));
      const current = modeFromSettings(director2);
      if (current === "off") return [];
      const memory = yield* host.read.pipe(Effect.map(hostMemoryUsedPercent));
      const read = yield* store.kernelState({ hostMemoryUsedPercent: memory });
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const verifying = (id: DirectorItemId) =>
        read.items.some((item) => item.id === id && item.state === "verifying");
      for (const map of [pendingEvidence, checkedAcceptance, lastAmbiguous])
        for (const id of map.keys()) if (!verifying(id)) map.delete(id);
      for (const id of notesSent.keys())
        if (!read.items.some((item) => item.id === id)) notesSent.delete(id);
      const state: KernelState = {
        ...read,
        busyItems: yield* busyItems(read, now),
        pendingEvidence,
        providerHoldLifted: yield* providerHoldLifted(read, now),
        // Suggest mode makes no model calls of its own; its flagged jobs ask Owner as before.
        secondRead: current === "live" && stopSecondReadOn(director2.stopSecondRead),
      };
      yield* startSecondReads(state);
      const actions = decide(state, wake, now);
      if (wake.type !== "heartbeat" && wake.type !== "changed" && wake.type !== "run_progress")
        yield* store.appendEvent({
          kind: "kernel.wake",
          actor: "kernel",
          summary: `Woke for ${wake.type.replaceAll("_", " ")}.`,
          itemId: "itemId" in wake ? wake.itemId : null,
          detail: { wake },
        });
      if (current === "shadow") {
        if (!shadowSeeded) yield* seedShadowLog;
        // Suggest mode: items Owner said "Do it" to, and anything already running, take the live
        // path; every other item only becomes a suggestion.
        const live = new Set(
          state.items
            .filter(
              (item) =>
                item.handlingReason !== undefined ||
                item.dispatchAcceptedAt !== null ||
                item.state === "running" ||
                item.state === "verifying",
            )
            .map((item) => item.id),
        );
        const onLive = (action: DirectorAction) =>
          "itemId" in action && action.itemId !== null && live.has(action.itemId);
        const proposals = actions.filter(isProposalAsk);
        yield* logShadow(
          state,
          actions.filter((action) => !onLive(action) && !isProposalAsk(action)),
        );
        if (proposals.length > 0) yield* runLive(state, proposals, now);
        if (live.size === 0) return actions;
        // Decide again with the suggestions set aside, so they neither take slots nor start.
        const suggestionsAside: KernelState = {
          ...state,
          items: state.items.map((item) =>
            live.has(item.id) || item.state !== "queued" ? item : { ...item, state: "needs_owner" },
          ),
        };
        yield* runLive(state, decide(suggestionsAside, wake, now).filter(onLive), now);
        return actions;
      }
      yield* runLive(state, actions, now);
      return actions;
    }).pipe(
      // A failed decision is logged and the next wake tries again; the kernel never stops.
      Effect.catchCause((cause) =>
        Effect.logWarning("Director kernel step failed", Cause.pretty(cause)).pipe(
          Effect.andThen(
            store
              .appendEvent({
                kind: "kernel.error",
                actor: "kernel",
                summary: "The Director could not finish a decision; it will try again.",
                detail: { wake: wake.type },
              })
              .pipe(Effect.ignore),
          ),
          Effect.as([] as ReadonlyArray<DirectorAction>),
        ),
      ),
    );

  /** Persists live decisions, then acts on them. */
  const runLive = (state: KernelState, actions: ReadonlyArray<DirectorAction>, now: number) =>
    Effect.gen(function* () {
      // Keep entries a dispatch just added (its run id may not be stored yet); drop the rest
      // once their item stops running.
      const running = new Map(
        state.items.filter((item) => item.state === "running").map((item) => [item.id, item]),
      );
      for (const [threadId, entry] of tracked)
        if (!running.has(entry.itemId)) tracked.delete(threadId);
      for (const item of running.values())
        if (
          item.threadId !== null &&
          item.runId !== null &&
          tracked.get(item.threadId)?.runId !== item.runId
        )
          tracked.set(item.threadId, { itemId: item.id, runId: item.runId });
      // A conflict means Owner changed an item mid-decision; his change already woke us again.
      const applied = yield* store.applyActions(state, actions, now).pipe(
        Effect.as(true),
        Effect.catchTag("DirectorBoardError", (error) =>
          error.reason === "conflict" ? Effect.succeed(false) : Effect.fail(error),
        ),
      );
      if (!applied) return;
      yield* perform(state, actions);
      // Evidence corrected while the item was verifying is checked again at once.
      for (const item of state.items)
        if (
          item.state === "verifying" &&
          checkedAcceptance.has(item.id) &&
          checkedAcceptance.get(item.id) !== acceptanceKey(item.acceptance) &&
          !actions.some((a) => a.type === "verify" && a.itemId === item.id)
        )
          yield* background(verify(item));
      // Evidence that was still pending (checks running, a site down) is checked again, and a
      // run whose end the event stream missed is read back, so it is not taken for a stall.
      if (now - lastRecheck >= HEARTBEAT_MS) {
        lastRecheck = now;
        for (const item of running.values())
          if (item.threadId !== null && item.runId !== null)
            yield* background(reconcileRun(item.threadId, item.id, item.runId));
        for (const item of state.items)
          if (
            item.state === "verifying" &&
            !actions.some((a) => a.type === "verify" && a.itemId === item.id)
          )
            yield* background(verify(item));
      }
    });

  /** Provider activity on a worker conversation renews its lease; a finished run reports. */
  const onDomainEvent = (event: OrchestrationV2DomainEvent) =>
    Effect.gen(function* () {
      const entry = tracked.get(event.threadId);
      if (entry === undefined) return;
      if (
        event.type === "run.updated" &&
        (entry.runId === null || event.payload.id === entry.runId)
      ) {
        const outcome = runOutcome(event.payload.status);
        if (outcome !== null) {
          tracked.delete(event.threadId);
          const costUsd = yield* runCostUsd(event.threadId, event.payload.id);
          const failure = yield* failureInfo(event.threadId, outcome, costUsd);
          yield* noteEnded(event.threadId, entry.itemId, outcome);
          return yield* offer({
            type: "run_finished",
            itemId: entry.itemId,
            runId: event.payload.id,
            outcome,
            ...failure,
            costUsd,
          });
        }
        entry.runId = event.payload.id;
      }
      if (event.type === "turn-item.updated" && event.payload.runId === entry.runId) {
        entry.step = (event.payload.title?.trim() || event.payload.type.replaceAll("_", " ")).slice(
          0,
          160,
        );
      }
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (now - (lastProgress.get(entry.itemId) ?? 0) < PROGRESS_THROTTLE_MS) return;
      lastProgress.set(entry.itemId, now);
      if (entry.runId !== null) {
        const costUsd = yield* runCostUsd(event.threadId, entry.runId);
        yield* store.noteLiveRun(entry.itemId, entry.runId, {
          costUsd,
          step: entry.step ?? "Working",
        });
        yield* offer({ type: "run_progress", itemId: entry.itemId, runId: entry.runId });
      }
    });

  const applyMode = (settingsValue: Director2Settings) =>
    Effect.gen(function* () {
      const next = modeFromSettings(settingsValue);
      const previous = yield* Ref.getAndSet(mode, next);
      if (previous === next) return;
      // Shadow memory comes from the timeline, so switching off and on records nothing twice.
      if (next === "shadow") yield* seedShadowLog.pipe(Effect.ignore);
      yield* store.setMode(next);
      yield* store
        .appendEvent({
          kind: "kernel.mode",
          actor: "system",
          summary:
            next === "off"
              ? "Director 2.0 is off."
              : next === "shadow"
                ? "The Director is in suggest mode: it proposes work and starts only what Owner says yes to."
                : "Director 2.0 is running work on its own, within its limits.",
          detail: { mode: next, settings: settingsValue },
        })
        .pipe(Effect.ignore);
      if (next !== "off") yield* offer({ type: "startup" });
    });

  // Collapse a burst of board changes and heartbeats into one decision; keep run facts in order.
  const drain = Effect.gen(function* () {
    const first = yield* Queue.take(wakes);
    const rest = yield* Queue.clear(wakes);
    let sweep = false;
    for (const wake of [first, ...rest]) {
      if (wake.type === "heartbeat" || wake.type === "changed") sweep = true;
      else yield* step(wake);
    }
    if (sweep) yield* step({ type: "changed" });
  });

  const start = Effect.gen(function* () {
    // Subscribe before reading, so a change landing in between is not missed.
    const changes = yield* settings.subscribeChanges;
    const initial = yield* settings.getSettings.pipe(Effect.option);
    // A stop-check question the current check no longer matches is withdrawn once at start
    // (2026-11-27); `item.update` does the same for an item it rewords. In every mode: it only
    // corrects the board (the item waits in the queue), and the kernel checks the wording again
    // before anything starts.
    yield* store.clearStaleStops.pipe(
      Effect.catch((error) => Effect.logWarning("Director: stale stop check failed", error)),
    );
    if (initial._tag === "Some") yield* applyMode(initial.value.director2);
    yield* forkParked(Stream.runForEach(changes, (next) => applyMode(next.director2)));
    yield* forkParked(Stream.runForEach(store.changes, () => offer({ type: "changed" })));
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event) =>
        tracked.size === 0 ? Effect.void : onDomainEvent(event).pipe(Effect.ignore),
      ),
    );
    yield* forkParked(
      offer({ type: "heartbeat" }).pipe(
        Effect.repeat(Schedule.spaced(HEARTBEAT_MS)),
        Effect.asVoid,
      ),
    );
    yield* forkParked(Effect.forever(drain));
  });

  const settle = Effect.gen(function* () {
    while (true) {
      yield* FiberSet.awaitEmpty(effects);
      const queued = yield* Queue.clear(wakes);
      if (queued.length === 0) return;
      for (const wake of queued) yield* step(wake);
    }
  });

  return DirectorKernel.of({ start, wake: offer, step, settle });
});

export const layer = Layer.effect(DirectorKernel, make);
