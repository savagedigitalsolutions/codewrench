import { Bell, Check, ArrowUpRight, Gauge, Monitor, RefreshCw, Server } from "lucide-react";
import { useNavigate, useParams, Link } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import {
  allowanceTone,
  collectLimitAccounts,
  cursorDisplayWindows,
  cursorWindowNote,
  formatResetPhrase,
  formatResetTitle,
  remainingPercent,
  sortAccountsByRemaining,
  sortWindowsByRemaining,
} from "@t3tools/shared/usageLimits";
import { createElement, useMemo, useState } from "react";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  isDirectorWorkerThread,
  type ModelSelection,
} from "@t3tools/contracts";
import { directorNoticeTarget } from "@t3tools/shared/calmInbox";
import { isBellEntryRead } from "@t3tools/shared/inboxState";
import { resolveModelSelectionEffortLabel } from "@t3tools/shared/model";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { isPairingExpired } from "../../connection/pairingExpired";
import { resolveThreadRouteRef } from "../../threadRoutes";
import {
  meaningfulProjectTitle,
  type ThreadNotificationKind,
} from "@t3tools/shared/threadNotificationText";
import {
  useProjects,
  useServerConfigs,
  useThreadShell,
  useThreadShells,
} from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironment,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  getProviderInstanceEntry,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import {
  useComposerDraftStore,
  useComposerThreadDraft,
  useEffectiveComposerModelState,
} from "../../composerDraftStore";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { resolveComposerProviderSelection } from "../ChatView.logic";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadProvenanceBadge, resolveThreadShellProvenance } from "../ThreadProvenanceBadge";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import {
  notificationProjectKey,
  notificationProjectTitles,
  threadNotificationKind,
  threadNotificationIdentity,
  threadShellNotificationText,
} from "../../threadNotificationCopy";
import { isSidebarSubagentThread, resolveSidebarThreadStatus } from "../Sidebar.logic";
import { Badge } from "../ui/badge";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadUsagePopover } from "../chat/ThreadUsagePopover";
import { resolveContextWindowModelDisplayName } from "../chat/ContextWindowMeter.logic";
import {
  describeConversationEnvironment,
  describeConversationModel,
  isSameModel,
} from "./conversationIdentity";
import { isAutoSelection } from "./routingForecast.logic";
import { useDirectorInbox } from "./agents/useDirectorInbox";
import { inboxReadAll, markBellRead, useInboxStates } from "./inboxStateStore";
import { bellBadge, bellReadAllTime, bellRows, bellThreadOpensBeside } from "./workbenchBell.logic";
import { AGENT_PEEK_VIEWS, useWorkbenchStore } from "./workbenchStore";
import { sessionKey, useWorkbenchPreferences, summarizePurpose } from "./workbenchPreferences";
import { currentProviderUsageLabel, currentProviderUsageTone, usageAlert } from "./workbenchUsage";
import { Cpu } from "lucide-react";

const NOTICE_TONES = {
  completed: "success",
  failed: "danger",
  limited: "danger",
  waiting_for_input: "info",
  waiting_for_approval: "warning",
} as const satisfies Record<ThreadNotificationKind, string>;

const toTitleCase = (label: string) => label.replace(/\b\w/g, (letter) => letter.toUpperCase());

export function WorkbenchNotifications() {
  const threads = useThreadShells();
  const inboxFor = useInboxStates();
  const assignments = useWorkbenchPreferences((s) => s.assignments);
  const director = useDirectorInbox();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const projectTitles = notificationProjectTitles(
    projects,
    (environmentId) => serverConfigs.get(environmentId)?.scratchWorkspaceRoot,
  );
  const threadNotices = threads.flatMap((thread) => {
    if (thread.archivedAt || isDirectorWorkerThread(thread.id) || isSidebarSubagentThread(thread)) {
      return [];
    }
    const status = resolveSidebarThreadStatus(thread);
    const kind = threadNotificationKind(
      status,
      status === "ready" && thread.latestRun?.status === "completed",
    );
    if (kind === null) return [];
    const text = threadShellNotificationText(thread, kind);
    const identity = threadNotificationIdentity(thread, status);
    const { signature, at } = identity;
    const project = meaningfulProjectTitle(
      projectTitles.get(notificationProjectKey(thread.environmentId, thread.projectId)),
      thread.title,
    );
    return [
      {
        row: null,
        thread,
        key: sessionKey(thread.environmentId, thread.id),
        tone: NOTICE_TONES[kind],
        label: toTitleCase(text.label),
        title: thread.title,
        excerpt: text.isFallback ? null : text.excerpt,
        project,
        at,
        signature,
        unread: !isBellEntryRead(inboxFor(thread.environmentId), {
          key: thread.id,
          ...identity,
        }),
      },
    ];
  });
  // What the Director and the agents need from you, counted the way Today counts it.
  const directorNotices = director.environmentId
    ? bellRows(director.needs, director.approvals, inboxFor(director.environmentId)).map((row) => ({
        row,
        thread: null,
        key: row.key,
        tone: row.tone,
        label: row.label,
        title: row.text,
        excerpt: null,
        project: null,
        at: row.at,
        signature: row.signature,
        unread: row.unread,
      }))
    : [];
  const notices = [...threadNotices, ...directorNotices].sort(
    (a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0),
  );
  const unread = notices.filter((n) => n.unread);
  const badge = bellBadge(unread.length);
  const markRead = (n: (typeof notices)[number]) => {
    if (n.thread) markBellRead(n.thread.environmentId, n.thread.id, n.signature);
    else if (director.environmentId) markBellRead(director.environmentId, n.key, n.signature);
  };
  const markAllRead = () => {
    const nowMs = Date.now();
    const environmentIds = new Set(threadNotices.map((n) => n.thread.environmentId));
    for (const environmentId of environmentIds)
      inboxReadAll(
        environmentId,
        bellReadAllTime(
          threadNotices.filter((n) => n.thread.environmentId === environmentId).map((n) => n.at),
          nowMs,
        ),
      );
    // These are read one by one, and "Mark All Read" starts each environment's list over.
    for (const n of directorNotices) markRead(n);
  };
  const openNotice = (n: (typeof notices)[number]) => {
    markRead(n);
    setOpen(false);
    const workbench = useWorkbenchStore.getState();
    if (!n.thread) {
      const target = director.directorOn ? directorNoticeTarget(n.key) : null;
      if (target) {
        workbench.openDirectorDecision(target);
        return;
      }
      // Today's Needs you list when the Director is on; the agents' tasks otherwise.
      workbench.setMode("agent");
      workbench.setAgentView(director.directorOn ? "today" : "tasks");
      return;
    }
    const { environmentId, id, lineage } = n.thread;
    const beside = bellThreadOpensBeside({
      directorOn: director.directorOn,
      sameEnvironment: environmentId === director.environmentId,
      agentThread: [id, lineage.rootThreadId].some(
        (threadId) =>
          isDirectorWorkerThread(threadId) ||
          director.itemThreadIds.has(threadId) ||
          assignments[sessionKey(environmentId, threadId)] !== undefined,
      ),
    });
    if (beside) {
      // Stays beside the board, the way Open on a Director card does.
      workbench.setMode("agent");
      if (!AGENT_PEEK_VIEWS.has(workbench.agentView)) workbench.setAgentView("today");
      workbench.setAgentPeek("side");
    } else workbench.setMode("thread");
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: id },
    });
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger aria-label={badge.label} data-wb-bell="">
        <Bell size={17} />
        {badge.badge !== null && <span>{badge.badge}</span>}
      </PopoverTrigger>
      <PopoverPopup width="lg" align="end">
        <div data-wb-notifications="">
          <header>
            <h2>Notifications</h2>
            <button disabled={!unread.length} onClick={markAllRead}>
              Mark All Read
            </button>
          </header>
          {notices.length ? (
            notices.slice(0, 40).map((n) => (
              <div key={n.key} data-unread={n.unread}>
                <button onClick={() => openNotice(n)}>
                  <span data-wb-notice-heading="">
                    <strong data-tone={n.tone}>{n.label}</strong>
                    <span>{n.title}</span>
                  </span>
                  {n.excerpt && <em>{n.excerpt}</em>}
                  <small>
                    {n.project ? `${n.project} · ` : ""}
                    {formatRelativeTimeLabel(n.at)}
                  </small>
                </button>
                {n.unread && (
                  <button aria-label={`Mark ${n.title} Read`} onClick={markRead.bind(null, n)}>
                    <Check size={16} />
                  </button>
                )}
              </div>
            ))
          ) : (
            <p>
              You’re all caught up. Finished work, sessions needing attention and the Director’s
              questions appear here.
            </p>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function WorkbenchUsage() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const accounts = sortAccountsByRemaining(collectLimitAccounts(presentations));
  const current = useThreadShell(resolveThreadRouteRef(useParams({ strict: false })));
  const currentProvider = current
    ? presentations
        .get(current.environmentId)
        ?.serverConfig?.providers.find(
          (p) =>
            p.instanceId ===
            (current.runtime?.providerInstanceId ?? current.modelSelection.instanceId),
        )
    : undefined;
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refreshAll = async () => {
    setBusy(true);
    setError(null);
    try {
      const results = await Promise.all(
        [...presentations.keys()].map((environmentId) => refresh({ environmentId, input: {} })),
      );
      if (results.some((r) => r._tag === "Failure"))
        setError("Some accounts could not refresh. The last reported values remain visible.");
    } catch {
      setError("Could not refresh usage. Try again when the connection is available.");
    } finally {
      setBusy(false);
    }
  };
  const alert = usageAlert(accounts);
  const usageModel = current?.modelSelection?.model;
  const usageLabel = currentProviderUsageLabel(currentProvider, usageModel);
  const usageTone = currentProviderUsageTone(currentProvider, usageModel);
  return (
    <Popover>
      <PopoverTrigger
        aria-label={alert ? `Subscription Usage, ${alert.message}` : "Subscription Usage"}
        data-wb-quota=""
        data-tone={usageTone ?? undefined}
        title={usageLabel}
      >
        <Gauge size={16} />
        <span>{usageLabel}</span>
        {alert ? <i aria-hidden data-wb-quota-dot={alert.level} /> : null}
      </PopoverTrigger>
      <PopoverPopup width="lg" align="end">
        <div data-wb-usage="">
          <header>
            <h2>Subscription Usage</h2>
            {createElement(
              "button",
              { "aria-label": "Refresh Subscription Usage", disabled: busy, onClick: refreshAll },
              <RefreshCw size={15} />,
              busy ? "Refreshing…" : "Refresh",
            )}
          </header>
          <p>
            Provider-reported allowance. Session context is shown separately in your conversation.
          </p>
          {currentProvider && !currentProvider.usageLimits?.windows.length && (
            <p>
              {currentProvider.displayName || currentProvider.driver} has not reported an allowance.
              The accounts below have separate subscriptions.
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          {accounts.length ? (
            accounts.map((a) => (
              <section key={a.key}>
                {createElement(
                  "h3",
                  null,
                  [a.displayName || a.driver, a.plan].filter(Boolean).join(" · "),
                )}
                {a.limits.windows.length ? (
                  sortWindowsByRemaining(
                    a.driver === "cursor"
                      ? cursorDisplayWindows(a.limits.windows)
                      : a.limits.windows,
                  ).map((w) => {
                    const remaining = Math.round(remainingPercent(w));
                    const tone = allowanceTone(w);
                    const exhausted = tone === "empty";
                    const note =
                      a.driver === "cursor" ? cursorWindowNote(w.id, exhausted) : undefined;
                    return (
                      <div key={w.id} data-wb-limit="" data-tone={tone}>
                        <span>{w.label}</span>
                        <strong>{exhausted ? "Used up" : `${remaining}% Left`}</strong>
                        <progress
                          aria-label={`${a.displayName || a.driver} ${w.label} ${exhausted ? "Used Up" : "Remaining"}`}
                          max={100}
                          value={remaining}
                        />
                        <small>
                          {note ? `${note} ` : null}
                          <Tooltip>
                            <TooltipTrigger render={<span tabIndex={0} />}>
                              {formatResetPhrase(w.resetsAt, Date.now())}
                            </TooltipTrigger>
                            {w.resetsAt ? (
                              <TooltipPopup side="bottom">
                                {formatResetTitle(w.resetsAt)}
                              </TooltipPopup>
                            ) : null}
                          </Tooltip>
                        </small>
                      </div>
                    );
                  })
                ) : (
                  <p>Allowance unavailable for this account.</p>
                )}
                <small>
                  Reported {new Date(a.limits.checkedAt).toLocaleString()}
                  {a.limits.unavailable ? " · Refresh Unavailable" : ""}
                </small>
              </section>
            ))
          ) : (
            <p>
              Your connected provider hasn’t reported subscription limits. Unknown usage is not
              treated as zero.
            </p>
          )}
          <Link to="/usage">
            Open Usage Details <ArrowUpRight size={14} />
          </Link>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function SessionPurposePreview({
  environmentId,
  threadId,
}: {
  environmentId: string;
  threadId: string;
}) {
  const purpose = useWorkbenchPreferences((s) => s.purposes[sessionKey(environmentId, threadId)]);
  const originalRequest = useEnvironmentQuery(
    purpose
      ? null
      : orchestrationEnvironment.v2.threadPurpose({
          environmentId: EnvironmentId.make(environmentId),
          input: { threadId: ThreadId.make(threadId) },
        }),
  );
  const text = purpose ? summarizePurpose(purpose.text) : originalRequest.data?.text;
  return (
    <div data-wb-purpose="">
      <strong>Original Goal</strong>
      <p>
        {text ??
          (originalRequest.error
            ? "Couldn’t load the original request. Open this session to view its history."
            : !originalRequest.isSuccess
              ? "Loading the original request…"
              : "No original request is available in this session’s saved history.")}
      </p>
      {text && <small>From Your Original Request</small>}
    </div>
  );
}

const SESSION_CHIP_TEXT =
  "sr-only @[720px]/chat-header:not-sr-only @[720px]/chat-header:max-w-40 @[720px]/chat-header:truncate";
const SESSION_MODEL_CHIP_TEXT =
  "sr-only @[720px]/chat-header:not-sr-only @[720px]/chat-header:max-w-52 @[720px]/chat-header:truncate";

/**
 * Which machine a conversation lives on and which account, model, and effort are selected for it
 * (or answered when the provider reports a different model). Always visible — including on draft
 * threads — so a reply cannot quietly run on the wrong machine, account, model, or effort.
 */
function ConversationIdentity({
  environmentId,
  threadId,
}: {
  environmentId: string;
  threadId: string;
}) {
  const scopedEnvironmentId = EnvironmentId.make(environmentId);
  const scopedRef = scopeThreadRef(scopedEnvironmentId, ThreadId.make(threadId));
  const shell = useThreadShell(scopedRef);
  const draftId = useComposerDraftStore((s) => s.getDraftIdByRef(scopedRef));
  const draftThread = useComposerDraftStore((s) => s.getDraftThreadByRef(scopedRef));
  const composerTarget = shell ? scopedRef : (draftId ?? scopedRef);
  const composerDraft = useComposerThreadDraft(composerTarget);
  const settings = useEnvironmentSettings(scopedEnvironmentId);
  const projects = useProjects();
  const projectId = shell?.projectId ?? draftThread?.projectId ?? null;
  const project = useMemo(
    () =>
      projectId
        ? (projects.find(
            (candidate) =>
              candidate.environmentId === scopedEnvironmentId && candidate.id === projectId,
          ) ?? null)
        : null,
    [projectId, projects, scopedEnvironmentId],
  );
  const navigate = useNavigate();
  const provenance = resolveThreadShellProvenance(shell);
  const parentShell = useThreadShell(
    provenance?.parentThreadId
      ? scopeThreadRef(scopedEnvironmentId, ThreadId.make(provenance.parentThreadId))
      : null,
  );
  const environment = useEnvironment(scopedEnvironmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const providers = useServerConfigs().get(scopedEnvironmentId)?.providers;
  const providerStatuses = providers ?? [];
  const providerInstanceEntries = useMemo(
    () =>
      sortProviderInstanceEntries(
        applyProviderInstanceSettings(deriveProviderInstanceEntries(providerStatuses), settings),
      ),
    [providerStatuses, settings],
  );
  const hasExistingThreadSelection =
    shell !== null &&
    (shell.runtime?.providerInstanceId !== undefined || shell.modelSelection !== undefined);
  const selectedProviderByThreadId =
    hasExistingThreadSelection && !composerDraft.modelSelectionExplicit
      ? null
      : (composerDraft.activeProvider ?? null);
  const { selectedProviderEntry, requestedDriverKind } = useMemo(
    () =>
      resolveComposerProviderSelection({
        entries: providerInstanceEntries,
        candidateInstanceIds: [
          selectedProviderByThreadId,
          shell?.runtime?.providerInstanceId,
          shell?.modelSelection?.instanceId,
          project?.defaultModelSelection?.instanceId,
        ],
        lockedProvider: null,
        lockedInstanceId: shell?.runtime?.providerInstanceId ?? shell?.modelSelection?.instanceId,
        explicitInstanceId: composerDraft.modelSelectionExplicit
          ? selectedProviderByThreadId
          : null,
      }),
    [
      composerDraft.modelSelectionExplicit,
      project?.defaultModelSelection?.instanceId,
      providerInstanceEntries,
      selectedProviderByThreadId,
      shell?.modelSelection?.instanceId,
      shell?.runtime?.providerInstanceId,
    ],
  );
  const selectedProvider = selectedProviderEntry?.driverKind ?? requestedDriverKind;
  const selectedInstanceId =
    selectedProviderEntry?.instanceId ??
    shell?.runtime?.providerInstanceId ??
    shell?.modelSelection?.instanceId ??
    null;
  const { selectedModel, modelOptions } = useEffectiveComposerModelState({
    threadRef: composerTarget,
    providers: providerStatuses,
    selectedProvider,
    selectedInstanceId,
    threadModelSelection: shell?.modelSelection ?? null,
    projectModelSelection: project?.defaultModelSelection ?? null,
    settings,
  });

  const where = describeConversationEnvironment({
    label: environment?.label ?? null,
    isPrimary: scopedEnvironmentId === primaryEnvironmentId,
    connected: connectedIds.includes(scopedEnvironmentId),
    pairingExpired: environment !== null && isPairingExpired(environment),
  });

  const resolvedInstanceId = selectedInstanceId ?? shell?.modelSelection?.instanceId ?? null;
  const resolvedModelSlug = selectedModel || shell?.modelSelection?.model || "";
  const resolvedOptions =
    (resolvedInstanceId ? modelOptions?.[resolvedInstanceId] : undefined) ??
    modelOptions?.[ProviderInstanceId.make(selectedProvider)] ??
    shell?.modelSelection?.options;
  const selection: ModelSelection | null =
    resolvedInstanceId && resolvedModelSlug
      ? {
          instanceId: resolvedInstanceId,
          model: resolvedModelSlug,
          ...(resolvedOptions && resolvedOptions.length > 0 ? { options: resolvedOptions } : {}),
        }
      : (shell?.modelSelection ?? null);
  const entry =
    selection && providers
      ? (selectedProviderEntry ?? getProviderInstanceEntry(providers, selection.instanceId))
      : selectedProviderEntry;
  const capabilities = selection
    ? entry?.models.find((candidate) => candidate.slug === selection.model)?.capabilities
    : undefined;
  const effortLabel = selection
    ? resolveModelSelectionEffortLabel({ selection, capabilities })
    : null;
  const answeringModel =
    shell && (!selection || isSameModel(selection.model, shell.modelSelection.model))
      ? (shell.latestRun?.answeringModel ?? null)
      : null;
  const autoTargetSelection = shell?.modelSelection ?? settings.defaultModelSelection;
  const auto =
    !composerDraft.modelSelectionExplicit &&
    isAutoSelection({
      mode: settings.routingMode,
      selection,
      defaultSelection: autoTargetSelection,
    });
  const modelDisplayName = selection
    ? resolveContextWindowModelDisplayName(
        selection,
        new Map(entry ? [[selection.instanceId, entry.models]] : []),
      )
    : null;
  const model = describeConversationModel({
    providerName: entry?.displayName ?? null,
    modelSlug: selection?.model ?? null,
    auto,
    effortLabel,
    answeringModel,
    modelName: modelDisplayName,
  });
  const compactModelText = model.mismatch
    ? (answeringModel ?? model.text)
    : [auto ? "Auto" : null, modelDisplayName ?? entry?.displayName ?? null, effortLabel]
        .filter((part): part is string => Boolean(part))
        .join(" · ") || model.text;
  const showModelBadge = Boolean(shell || selection);
  return (
    <div data-wb-session-identity="">
      {provenance && (
        <ThreadProvenanceBadge
          provenance={provenance}
          textClassName={SESSION_CHIP_TEXT}
          parentTitle={parentShell?.title ?? null}
          {...(provenance.parentThreadId
            ? {
                onOpenParent: () => {
                  const parentId = provenance.parentThreadId;
                  if (!parentId) return;
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: { environmentId, threadId: parentId },
                  });
                },
              }
            : {})}
        />
      )}
      <Badge
        className="min-w-5 max-w-full shrink"
        size="sm"
        title={where.title}
        variant={
          where.tone === "offline" ? "warning" : where.tone === "remote" ? "outline" : "secondary"
        }
      >
        {where.tone === "remote" ? <Server aria-hidden /> : <Monitor aria-hidden />}
        {/* Below ~720px the header shows icons only; the text stays for screen readers. */}
        <span className={SESSION_CHIP_TEXT}>{where.text}</span>
      </Badge>
      {showModelBadge && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Badge
                className="min-w-5 max-w-full shrink"
                size="sm"
                title={model.title}
                variant={model.mismatch ? "warning" : "secondary"}
              />
            }
          >
            <Cpu aria-hidden />
            <span
              className="max-w-28 truncate @max-[400px]/chat-header:hidden @[720px]/chat-header:hidden"
              data-wb-session-model-compact=""
            >
              {compactModelText}
            </span>
            <span className={SESSION_MODEL_CHIP_TEXT}>{model.text}</span>
          </TooltipTrigger>
          <TooltipPopup>{model.title}</TooltipPopup>
        </Tooltip>
      )}
    </div>
  );
}

/** The agent, machine and model chips that follow the title. Icons only when the header is narrow. */
export function WorkbenchSessionIdentity({
  environmentId,
  threadId,
}: {
  environmentId: string;
  threadId: string;
}) {
  const key = sessionKey(environmentId, threadId);
  const agentId = useWorkbenchPreferences((s) => s.assignments[key]);
  const agent = useWorkbenchPreferences((s) => s.agents.find((a) => a.id === agentId));
  const scopedRef = scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId));
  const started = useThreadShell(scopedRef) !== null;
  const hasDraft = useComposerDraftStore((s) => s.getDraftThreadByRef(scopedRef) !== null);
  if (!started && !hasDraft && !agent) return null;
  return (
    <div data-wb-session-bar="identity">
      {agent && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                onClick={() => {
                  useWorkbenchPreferences.getState().selectAgent(agent.id);
                  useWorkbenchStore.getState().setMode("agent");
                }}
              />
            }
          >
            <i data-wb-session-dot="" style={{ background: agent.color }} />
            <span className={SESSION_CHIP_TEXT}>{agent.name}</span>
          </TooltipTrigger>
          <TooltipPopup side="bottom">Open {agent.name}</TooltipPopup>
        </Tooltip>
      )}
      <ConversationIdentity environmentId={environmentId} threadId={threadId} />
    </div>
  );
}

/** The context window button at the header's right edge, beside the panel buttons. */
export function WorkbenchSessionContext({
  environmentId,
  threadId,
  contextPercent,
}: {
  environmentId: string;
  threadId: string;
  contextPercent: number | null;
}) {
  if (contextPercent === null) return null;
  return (
    <div data-wb-session-bar="">
      <ThreadUsagePopover
        environmentId={environmentId}
        threadId={threadId}
        contextPercent={contextPercent}
      />
    </div>
  );
}
