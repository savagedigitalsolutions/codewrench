import {
  CommandId,
  DirectorBoardError,
  DirectorSessionAction,
  type DirectorSessionRow,
  type DirectorSessionsScope,
  type ModelSelection,
  type ServerProvider,
  type WorkspaceAgent,
  type AgentWorkspaceError,
  MessageId,
  ThreadId,
  OrchestratorMcpFailure,
  type DirectorBoard,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { accountLabel } from "@t3tools/shared/accountMeters";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { threadHasQueuedTurnStart } from "../orchestration-v2/ThreadSettlementService.ts";
import {
  ownerDecisionText,
  staleRequestDecision,
  NO_ANSWER_REASON,
} from "../orchestration-v2/StaleRequests.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import { directorItemIdOfThread } from "./DirectorDispatch.ts";

/** Keep finished sessions visible for 7 days so completed runs don't vanish overnight. */
const FINISHED_SESSION_RETENTION_MS = 7 * 86_400_000;

const EFFORT_OPTION_IDS = ["effort", "reasoningEffort", "reasoning", "variant"] as const;
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const formatSelectionEffort = (
  selection: ModelSelection,
  provider: ServerProvider | undefined,
  modelSlug: string,
): string | null => {
  const options = selection.options;
  if (!options?.length) return null;
  const model =
    provider?.models.find((entry) => entry.slug === modelSlug) ??
    provider?.models.find((entry) => entry.slug === selection.model);
  for (const optionId of EFFORT_OPTION_IDS) {
    const chosen = options.find((opt) => opt.id === optionId);
    if (!chosen || typeof chosen.value !== "string") continue;
    const raw = chosen.value.trim();
    if (!raw) continue;
    const descriptor = model?.capabilities?.optionDescriptors?.find(
      (entry) => entry.id === optionId && entry.type === "select",
    );
    const descriptorLabel =
      descriptor && descriptor.type === "select"
        ? descriptor.options.find((opt) => opt.id === raw)?.label
        : undefined;
    if (descriptorLabel) return descriptorLabel;
    return EFFORT_LABELS[raw.toLowerCase()] ?? `${raw.slice(0, 1).toUpperCase()}${raw.slice(1)}`;
  }
  return null;
};

const formatSessionModelLabel = (
  shell: Shell,
  item: Item,
  providersById: ReadonlyMap<string, ServerProvider>,
): string => {
  if (item?.ranOn) {
    const provider = providersById.get(item.ranOn.selection.instanceId);
    const effort = formatSelectionEffort(
      item.ranOn.selection,
      provider,
      item.ranOn.selection.model,
    );
    const modelPart = effort ? `${item.ranOn.modelName} · ${effort}` : item.ranOn.modelName;
    const account = item.ranOn.accountName.trim()
      ? item.ranOn.accountName
      : accountLabel(item.ranOn.selection.instanceId, provider?.displayName);
    return `${modelPart} on ${account}`;
  }
  const provider = providersById.get(shell.providerInstanceId);
  const modelSlug = shell.latestRunAnsweringModel ?? shell.modelSelection.model;
  const modelName = provider?.models.find((entry) => entry.slug === modelSlug)?.name ?? modelSlug;
  const effort = formatSelectionEffort(shell.modelSelection, provider, modelSlug);
  const modelPart = effort ? `${modelName} · ${effort}` : modelName;
  return `${modelPart} on ${accountLabel(shell.providerInstanceId, provider?.displayName)}`;
};

export const SessionAction = DirectorSessionAction;
type Action = typeof SessionAction.Type;
export const SessionView = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  status: Schema.String,
  lastActivity: Schema.String,
  itemId: Schema.NullOr(Schema.String),
  pendingRequests: Schema.Array(Schema.String),
});
type Shell = OrchestrationV2ThreadShell;
const sessionItems = (board: DirectorBoard) => {
  const byThread = new Map(board.items.map((item) => [item.threadId, item]));
  const byId = new Map(board.items.map((item) => [item.id, item]));
  return (s: Shell) => {
    const id = directorItemIdOfThread(s.id);
    return byThread.get(s.id) ?? (id ? byId.get(id) : undefined);
  };
};
type Item = DirectorBoard["items"][number] | undefined;
const agentStarted = (s: Shell, item: Item) =>
  s.createdBy !== "user" &&
  (s.createdBy === "agent" || s.lineage.relationshipToParent === "subagent" || item !== undefined);
const idle = (s: Shell, now: number) =>
  s.pinnedAt == null &&
  s.activeRunId === null &&
  s.activityRunStatus == null &&
  s.archivedAt === null &&
  !["queued", "preparing", "starting", "running", "waiting"].includes(s.status) &&
  !threadHasQueuedTurnStart(s, now) &&
  !s.pendingBackgroundTasks?.length &&
  !(s.snoozedUntil && DateTime.toEpochMillis(s.snoozedUntil) > now);
const stopped = (s: Shell) =>
  s.status === "failed" || s.status === "interrupted" || s.stoppedByRestart === true;
const requestsOf = (s: Shell) =>
  [s.pendingRuntimeRequest, s.pendingAccessRequest].flatMap((r) =>
    r ? [`${r.kind} (${r.id})`] : [],
  );

const sessionGroup = (s: Shell, item: Item, now: number): DirectorSessionRow["group"] | null => {
  if (s.archivedAt || s.deletedAt) return null;
  if (
    s.pendingAccessRequest ||
    s.pendingRuntimeRequest ||
    s.hasActionableProposedPlan ||
    item?.state === "needs_owner"
  )
    return "waiting";
  if (
    s.activeRunId ||
    s.activityRunStatus ||
    ["queued", "preparing", "starting", "running", "waiting"].includes(s.status)
  )
    return "running";
  if (stopped(s) && s.settledOverride !== "settled") return "stopped";
  if (
    (s.status === "completed" || s.settledOverride === "settled") &&
    now - DateTime.toEpochMillis(s.latestRunCompletedAt ?? s.settledAt ?? s.updatedAt) <=
      FINISHED_SESSION_RETENTION_MS
  )
    return "finished";
  return null;
};
const sessionError = (e: OrchestratorMcpFailure) =>
  new DirectorBoardError({
    reason: e.code === "invalid_request" ? "invalid_state" : "storage",
    detail: e.message,
  });
const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const readError = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Could not read the session.",
  });
const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const read = (id: ThreadId) => threads.getThreadShell(id).pipe(Effect.mapError(readError));
  const snapshot = threads
    .getShellSnapshot({ location: "active" })
    .pipe(Effect.mapError(readError));
  const dispatch = (cmd: Parameters<typeof threads.dispatch>[0]) =>
    threads.dispatch(cmd).pipe(
      Effect.asVoid,
      Effect.mapError(() =>
        refused("Session action declined. Refresh the session before trying again."),
      ),
    );
  // Only a direct user message in the invoking turn can name a personal session.
  const named = (caller: ThreadId, target: Shell) =>
    Effect.gen(function* () {
      const source = yield* read(caller);
      if (!source?.latestRunId || target.createdBy !== "user") return false;
      const { messages } = yield* threads
        .getThreadRecords(caller, ["messages"], {
          messageRunIds: [source.latestRunId],
          messageRoles: ["user"],
        })
        .pipe(Effect.mapError(readError));
      return messages.some(
        (m) =>
          m.createdBy === "user" &&
          m.text
            .split(/[^\w:.-]+/u)
            .some((token) => token === target.id || token.replace(/[.:]+$/u, "") === target.id),
      );
    });
  const list = (board: DirectorBoard, caller: ThreadId, id?: ThreadId) =>
    Effect.gen(function* () {
      const shells = id ? [yield* read(id)] : (yield* snapshot).threads;
      const views = [];
      const itemFor = sessionItems(board);
      for (const s of shells) {
        if (!s || (!agentStarted(s, itemFor(s)) && !(id && (yield* named(caller, s))))) continue;
        views.push({
          threadId: s.id,
          title: s.title,
          status: s.archivedAt
            ? "archived"
            : s.settledOverride === "settled"
              ? "settled"
              : s.status,
          lastActivity: DateTime.formatIso(s.updatedAt),
          itemId: itemFor(s)?.id ?? null,
          pendingRequests: requestsOf(s),
        });
      }
      return views;
    });
  const change = (s: Shell, action: Action, item: Item, ownerArchive = false) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      if (
        !idle(s, DateTime.toEpochMillis(now)) ||
        s.pendingRuntimeRequest ||
        s.pendingAccessRequest ||
        s.hasActionableProposedPlan ||
        item?.state === "needs_owner"
      )
        return yield* refused("This session is protected, busy or waiting for a decision.");
      const key = `director-session:${s.id}:${action}:${DateTime.toEpochMillis(s.updatedAt)}`;
      const base = { threadId: s.id, commandId: CommandId.make(key) };
      if (action === "resume") {
        if (!stopped(s) || s.settledOverride === "settled" || s.limitRecovery?.autoResume)
          return yield* refused("This session is not stopped mid-work.");
        return yield* dispatch({
          ...base,
          type: "message.dispatch",
          messageId: MessageId.make(key),
          idleSnapshotAt: s.updatedAt,
          text: "Continue the unfinished work from where you stopped.",
          createdBy: "agent",
          creationSource: "server",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
      }
      if (
        (s.status !== "completed" && !(ownerArchive && stopped(s))) ||
        s.autoSettleDisabledAt != null ||
        s.pullRequests?.some(
          (p) => p.snapshot?.state !== "merged" && p.snapshot?.state !== "closed",
        )
      )
        return yield* refused("Only finished sessions can be settled or archived.");
      let current = s;
      if (s.settledOverride !== "settled") {
        yield* dispatch({
          ...base,
          type: "thread.auto-settle",
          commandId: CommandId.make(key + ":settle"),
          idleSnapshotAt: s.updatedAt,
          snapshotAt: s.updatedAt,
          settledAt: now,
        });
        if (action === "archive") {
          const fresh = yield* read(s.id);
          if (
            !fresh ||
            !idle(fresh, DateTime.toEpochMillis(now)) ||
            fresh.pendingRuntimeRequest ||
            fresh.pendingAccessRequest ||
            fresh.hasActionableProposedPlan ||
            fresh.settledOverride !== "settled"
          )
            return yield* refused("The session changed before archive.");
          current = fresh;
        }
      }
      if (action === "archive")
        yield* dispatch({
          ...base,
          type: "thread.auto-archive",
          idleSnapshotAt: current.updatedAt,
          snapshotAt: current.updatedAt,
        });
    });
  const act = (board: DirectorBoard, caller: ThreadId, id: ThreadId, action: Action) =>
    Effect.gen(function* () {
      const s = yield* read(id);
      const item = s ? sessionItems(board)(s) : undefined;
      if (!s || (!agentStarted(s, item) && !(yield* named(caller, s))))
        return yield* refused("Session outside Director scope.");
      yield* change(s, action, item);
    });
  const listForOwner = (
    board: DirectorBoard,
    agents: readonly WorkspaceAgent[],
    scope: typeof DirectorSessionsScope.Type = "agents",
  ) =>
    Effect.gen(function* () {
      const sessions: DirectorSessionRow[] = [];
      const owners = new Map<string, string>();
      for (const agent of agents) {
        for (const id of [agent.primaryThreadId, ...(agent.threadIds ?? [])]) {
          if (id) owners.set(id, agent.profile.id);
        }
      }
      const providers = Option.isSome(registry) ? yield* registry.value.getProviders : [];
      const providersById = new Map<string, ServerProvider>(
        providers.map((provider) => [provider.instanceId, provider]),
      );
      const itemFor = sessionItems(board);
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      for (const shell of (yield* snapshot).threads) {
        const item = itemFor(shell);
        const agent = agentStarted(shell, item);
        if (!agent && scope === "agents") continue;
        const group = sessionGroup(shell, item, now);
        if (!group) continue;
        sessions.push({
          threadId: shell.id,
          title: shell.title,
          startedBy: agent ? "agent" : "you",
          group,
          agentId: item?.laneAgentId ?? owners.get(shell.id) ?? null,
          itemId: item?.id ?? null,
          lastActivity: DateTime.formatIso(shell.updatedAt),
          pendingRequests: requestsOf(shell),
          modelLabel: formatSessionModelLabel(shell, item, providersById),
        });
      }
      return { sessions: sessions.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity)) };
    }).pipe(Effect.mapError(sessionError));

  const actForOwner = (board: DirectorBoard, id: ThreadId, action: Action) =>
    Effect.gen(function* () {
      const shell = yield* read(id);
      if (!shell || shell.deletedAt) return yield* refused("This session is no longer available.");
      yield* change(shell, action, sessionItems(board)(shell), action === "archive");
      return { ok: true as const };
    }).pipe(Effect.mapError(sessionError));
  const sweep = (
    board: DirectorBoard,
    now: number,
    limit: number,
    dry: boolean,
    expireAfterDays: number | null,
  ) =>
    Effect.gen(function* () {
      if (limit <= 0) return [];
      const lines: string[] = [];
      const shells = (yield* snapshot).threads;
      const itemFor = sessionItems(board);
      for (const s of shells) {
        if (lines.length >= limit) break;
        const item = itemFor(s);
        if (
          item?.handlingReason ||
          !agentStarted(s, item) ||
          !idle(s, now) ||
          s.settledOverride !== null ||
          s.autoSettleDisabledAt != null ||
          s.limitRecovery?.autoResume ||
          now - DateTime.toEpochMillis(s.updatedAt) < 30 * 60_000
        )
          continue;
        const request = s.pendingRuntimeRequest;
        let label: string;
        let apply: Effect.Effect<void, OrchestratorMcpFailure> = Effect.void;
        if (request) {
          const records = yield* threads
            .getThreadRecords(s.id, ["turnItems"], {
              turnItemTypes: ["user_input_request", "approval_request"],
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (records === null) {
            lines.push(`Skipped unreadable request — ${s.title.slice(0, 120)} (${s.id})`);
            continue;
          }
          const record = records.turnItems.find(
            (t) =>
              (t.type === "user_input_request" || t.type === "approval_request") &&
              t.requestId === request.id,
          );
          const questions = record?.type === "user_input_request" ? record.questions : [];
          const question =
            questions.map((q) => q.question).join(" ") ||
            (record?.type === "approval_request" ? record.prompt : "") ||
            "";
          const protectedRequest =
            !question ||
            !!s.pendingAccessRequest ||
            item?.state === "needs_owner" ||
            ownerDecisionText(s.title + " " + question);
          const cmd = {
            commandId: CommandId.make(
              `director-sweep:${request.id}:${DateTime.toEpochMillis(s.updatedAt)}`,
            ),
            threadId: s.id,
            requestId: request.id,
            idleSnapshotAt: s.updatedAt,
            type: "runtime-request.respond" as const,
          };
          if (
            !protectedRequest &&
            questions.length === 1 &&
            /^which command should i use to finish (?:the|this) pull request\?$/i.test(
              question.trim(),
            )
          ) {
            label = "answer from the merge rule";
            apply = dispatch({
              ...cmd,
              answers: {
                [questions[0]!.id]: "Use ~/github/claude-config/scripts/thread finish <pr>.",
              },
            });
          } else if (
            staleRequestDecision({
              thread: s,
              nowMs: now,
              expireAfterDays,
              directorAsk: item?.state === "needs_owner",
              hardStop: protectedRequest,
            }) === "close" &&
            expireAfterDays !== null
          ) {
            label = "close the unanswered request";
            apply = dispatch({
              ...cmd,
              decision: "cancel",
              reason: NO_ANSWER_REASON(expireAfterDays),
            });
          } else label = `ask Owner about ${question.slice(0, 160) || request.kind}`;
        } else if (s.pendingAccessRequest || item?.state === "needs_owner")
          label = "ask Owner about the pending decision";
        else if (stopped(s) && !item && s.lastErrorClass !== "usage_limit") {
          label = "resume";
          apply = change(s, "resume", item);
        } else if (s.lineage.relationshipToParent === "subagent" && s.status === "completed") {
          label = "settle the finished child";
          apply = change(s, "settle", item);
        } else if (
          (s.lineage.relationshipToParent === "subagent" && s.status === "idle") ||
          (stopped(s) && item)
        )
          label = "ask Owner whether to continue";
        else continue;
        const result = dry
          ? "Would " + label
          : yield* apply.pipe(
              Effect.match({
                onFailure: () => "Skipped (session unavailable)",
                onSuccess: () => label,
              }),
            );
        lines.push(`${result} — ${s.title.slice(0, 120)} (${s.id})`);
      }
      return lines;
    });
  return { list, act, listForOwner, actForOwner, sweep };
});
export class DirectorSessions extends Context.Service<
  DirectorSessions,
  Effect.Success<typeof make>
>()("t3/director/DirectorSessions") {}
export const layer = Layer.effect(DirectorSessions, make);

export const ownerRequests = (
  sessions: DirectorSessions["Service"],
  board: Effect.Effect<DirectorBoard, DirectorBoardError>,
  roster: Effect.Effect<readonly WorkspaceAgent[], AgentWorkspaceError>,
) => ({
  list: (input: { readonly scope?: typeof DirectorSessionsScope.Type | undefined }) =>
    Effect.gen(function* () {
      const current = yield* board;
      const agents = yield* roster.pipe(
        Effect.mapError(
          () =>
            new DirectorBoardError({
              reason: "storage",
              detail: "Could not read the agent roster.",
            }),
        ),
      );
      return yield* sessions.listForOwner(current, agents, input.scope);
    }),
  act: (input: { readonly threadId: ThreadId; readonly action: Action }) =>
    board.pipe(
      Effect.flatMap((current) => sessions.actForOwner(current, input.threadId, input.action)),
    ),
});
