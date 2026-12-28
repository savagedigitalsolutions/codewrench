import { Button } from "../ui/button";
import { useAtomValue } from "@effect/atom-react";
import {
  AGENT_TASKS_COMPLETED_PAGE,
  CommandId,
  MessageId,
  ThreadId,
  type EnvironmentId,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { projectEnvironment } from "../../state/projects";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { CampaignsView } from "../campaigns/CampaignsView";
import { SchedulesView } from "./SchedulesView";
import { AgentCheckInInbox } from "./AgentCheckInInbox";
import { AgentTeamBoard } from "./AgentTeamBoard";
import { buildAgentBoard } from "@t3tools/client-runtime/state/agent-board";
import { countPendingByAgent } from "@t3tools/client-runtime/operations/agent-check-ins";
import { useAllCheckIns, usePendingCheckIns } from "./useAgentCheckIns";
import type { AgentTasksState } from "@t3tools/client-runtime/operations/agent-tasks";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { AgentMainFeed } from "./AgentMainFeed";
import { AgentApprovalCards, useAgentApprovals } from "./AgentApprovalCards";
import { AgentAccountsPanel } from "./AgentAccountsPanel";
import { AgentBriefCard } from "./AgentBriefCard";
import { AgentUpdatesPanel } from "./AgentUpdatesPanel";
import { latestBrief } from "./agentBrief.logic";
import { useEnvironmentThread } from "../../state/threads";
import * as Option from "effect/Option";
import { Atom } from "effect/unstable/reactivity";
import { AgentMakeView, type PostTarget } from "./AgentMakeView";
import { AgentTasksView, type OpenTarget } from "./AgentTasksView";
import {
  agentName,
  agentThreadOwners,
  buildMadeItems,
  taskHeadline,
  taskThreadOf,
  splitNotNow,
  countTasksByAgent,
  withoutAccessItems,
} from "./agentTasks.logic";
import { collectAgentUpdates, resolveMainAgent } from "./agentUpdates.logic";
import { useAgentSyncStatus, useAgentSyncTarget } from "./useAgentSync";
import { TASKS_NEED_SERVER_UPDATE } from "@t3tools/client-runtime/errors";
import { agentKickoffMessage } from "@t3tools/client-runtime/operations/agent-kickoff";
import { selectOldTransferCopies } from "@t3tools/client-runtime/operations/agent-conversation-sync";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useClientSettings } from "../../hooks/useSettings";
import { useThreadActions } from "../../hooks/useThreadActions";
import { AGENTS_CHANGED_EVENT } from "./useAgentWorkspace";
import {
  NEW_AGENT_CONVERSATION_EVENT,
  resolveRememberedConversation,
  type NewAgentConversationRequest,
} from "./agentConversationTabs.logic";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { AgentAvatar } from "./AgentAvatar";
import { useAgentWorkspace } from "./useAgentWorkspace";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useAgentTasksSupport } from "../../hooks/useAgentTasksSupport";
import { GrokBotMigration } from "./GrokBotMigration";
import { useState, useEffect, useMemo, useRef, useEffectEvent, type ReactNode } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { parseThreadPath } from "./tabMemory";
import { AgentDetails } from "./agents/AgentDetails";
import { AgentSettingsForm } from "./agents/AgentSettingsForm";
import { CallDirectorButton } from "../../voice/CallDirectorButton";
import { useDirectorCallLive } from "../../voice/directorCallLive";
import { deriveAgentAvatarStates } from "./agents/agentAvatarState";
import { ComputersPanel } from "../computers/ComputersPanel";
import { DirectorFeed } from "./agents/DirectorFeed";
import { DirectorSwitches } from "./agents/DirectorSwitches";
import { AgentQuestions } from "./agents/AgentQuestions";
import { FirstRun } from "./agents/FirstRun";
import { LaneSettings, TeamView } from "./agents/TeamView";
import { DirectorElsewhereBanner } from "./agents/DirectorElsewhereBanner";
import { AccountMeters } from "./agents/AccountMeters";
import { NextDecision } from "./agents/NextDecision";
import { CalmDecision } from "./agents/CalmDecision";
import { DirectorTabs } from "./agents/DirectorTabs";
import { SessionsView } from "./agents/SessionsView";
import { calmInbox } from "./agents/calmInbox.logic";
import { TodayView } from "./agents/TodayView";
import { WorkView } from "./agents/WorkView";
import {
  directorElsewhere,
  outcomeFromText,
  resolveAgentView,
  voiceAsks,
} from "./agents/director2.logic";
import { useSuggestionsAside } from "./agents/useSuggestionsAside";
import { useOutcomeChips } from "./agents/useOutcomeChips";
import { useVoiceAsksDone } from "./agents/useVoiceAsksDone";
import { useDirector2Settings, useDirectorBoard, useDirectorCommand } from "./agents/useDirector2";
import { useDirector2Setup } from "./agents/useDirector2Setup";
import { triageNeeds } from "./agents/needsTriage";
import { companyBoard, directorCompaniesForAgents } from "@t3tools/shared/director2Board";
import { WatchInPlaceContext } from "./AgentWatch";
import { randomUUID } from "../../lib/utils";
import type { AgentView } from "./workbenchStore";

import {
  Plus,
  Settings2,
  MessageSquare,
  LayoutGrid,
  Inbox,
  Megaphone,
  CalendarClock,
  ListChecks,
  SquarePen,
  Crown,
  KeyRound,
  BellRing,
  Archive,
  Monitor,
  Sparkles,
  ToggleRight,
  Wrench,
  ChevronDown,
} from "lucide-react";
import { useProjects, useServerConfigs, useThreadShells } from "../../state/entities";
import { useUiStateStore } from "../../uiStateStore";
import { countOwnThreadsWaiting } from "@t3tools/client-runtime/state/thread-attention";
import { useConnectedEnvironmentIds, useEnvironments } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";

import { AGENT_PEEK_VIEWS, useWorkbenchStore } from "./workbenchStore";
import { useNotNow } from "./useNotNow";
import { useStaleRequestOlderAfterDays } from "../../hooks/useSettings";
import { useInboxState } from "./inboxStateStore";
import { findUnusedAgents } from "./agentRoster.logic";
import {
  AGENT_COLORS,
  projectKey,
  sessionKey,
  useWorkbenchPreferences,
  type AgentProfile,
} from "./workbenchPreferences";

const NO_TEAM_THREADS = Atom.make(new Map<ThreadId, never>());

/** What the Director does, shown under its name with Director 2.0 on. */
const DIRECTOR_ROLE = "Plans the work and hands it to your agents";

export function AgentWorkspace({ railOnly = false }: { railOnly?: boolean }) {
  const {
    agents: localAgents,
    selectedAgentId,
    agentEnvironmentId,
    selectAgentEnvironment,
    assignments,
    selectAgent,
    assign,
    storageError,
  } = useWorkbenchPreferences();
  // The tab works against one environment at a time; the stored choice defaults to primary.
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const { environments } = useEnvironments();
  const connectedIds = useConnectedEnvironmentIds();
  const serverConfigs = useServerConfigs();
  // A stored choice for an environment that has since been removed falls back to primary.
  const environmentId = (
    environments.some((e) => e.environmentId === agentEnvironmentId)
      ? agentEnvironmentId
      : primaryEnvironmentId
  ) as EnvironmentId | null;
  const workspace = useAgentWorkspace(environmentId);
  // Moving is the manual path; with sync on, both environments already hold every agent.
  const syncTargetId = useAgentSyncTarget();
  const syncStatus = useAgentSyncStatus();
  const syncedAt = syncStatus.syncedAt;
  const refreshWorkspace = useEffectEvent(() => void workspace.refresh());
  useEffect(() => {
    if (syncedAt !== null) refreshWorkspace();
  }, [syncedAt]);
  // A filed or reviewed check-in can pause or finish a goal, which changes the agent's revision.
  const pendingCheckIns = usePendingCheckIns(workspace.environmentId, workspace.connected);
  const checkInsUpdatedAt = pendingCheckIns.updatedAt;
  useEffect(() => {
    if (checkInsUpdatedAt > 0) refreshWorkspace();
  }, [checkInsUpdatedAt]);
  const pendingByAgent = useMemo(
    () => countPendingByAgent(pendingCheckIns.checkIns),
    [pendingCheckIns.checkIns],
  );
  const environmentOptions = environments.filter(
    (e) =>
      e.environmentId === environmentId ||
      (connectedIds.includes(e.environmentId) && serverConfigs.has(e.environmentId)),
  );
  const saveAgent = (agent: AgentProfile) => {
    void workspace.saveProfile(agent).catch((e) => setError(e.message));
  };
  const projects = useProjects();
  const threads = useThreadShells();
  const navigate = useNavigate();
  const { archiveThread } = useThreadActions();
  const ensureScratch = useAtomCommand(projectEnvironment.ensureScratch, { reportFailure: false });
  const persistThread = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const config = environmentId ? serverConfigs.get(environmentId) : undefined;
  const providerEntries = deriveProviderInstanceEntries(config?.providers ?? []);
  const setAgentView = useWorkbenchStore((s) => s.setAgentView);
  const agentPeek = useWorkbenchStore((s) => s.agentPeek);
  const setAgentPeek = useWorkbenchStore((s) => s.setAgentPeek);
  // With Director 2.0 on, the remembered view maps onto Today, Work, Team or Computers.
  const director2 = useDirector2Settings(workspace.environmentId);
  const director2On = director2.supported && director2.value.enabled;
  const agentView = resolveAgentView(
    useWorkbenchStore((s) => s.agentView),
    director2On,
  );
  // The board is always read from the environment this tab is on, so the only mismatch is the
  // tab sitting on an environment without the Director while another connected one runs it.
  const elsewhere = directorElsewhere({
    currentId: director2On ? null : workspace.environmentId,
    environments: environmentOptions.map((e) => {
      const other = serverConfigs.get(e.environmentId);
      return {
        id: e.environmentId,
        label: e.label,
        connected: connectedIds.includes(e.environmentId),
        directorOn:
          other?.environment.capabilities.director2Settings === true &&
          other.settings.director2?.enabled === true,
      };
    }),
  });
  const setMode = useWorkbenchStore((s) => s.setMode);
  const [editing, setEditing] = useState<AgentProfile | null>(null);
  // The campaign post a Make card opened; Campaigns opens on it. Any other way in starts fresh.
  const [campaignFocus, setCampaignFocus] = useState<PostTarget | null>(null);
  if (campaignFocus && agentView !== "campaigns") setCampaignFocus(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Browser-local agents belong to the primary environment only.
  const agents = workspace.ready
    ? workspace.entries.filter((a) => !a.archivedAt).map((a) => a.profile)
    : workspace.isPrimary
      ? localAgents
      : [];
  const selectedRecord =
    workspace.entries.find((a) => !a.archivedAt && a.profile.id === selectedAgentId) ??
    workspace.entries.find((a) => !a.archivedAt);
  const selected = agents.find((a) => a.id === selectedAgentId) ?? agents[0];
  const conversations = threads.filter(
    (t) =>
      !t.archivedAt &&
      t.environmentId === workspace.environmentId &&
      (assignments[sessionKey(t.environmentId, t.id)] === selected?.id ||
        selectedRecord?.threadIds?.includes(t.id)),
  );
  // Minute clock so a run going quiet shows without waiting for another event.
  const nowMinute = useNowMinute();
  const boardEntries = useMemo(
    () =>
      workspace.ready && workspace.environmentId
        ? buildAgentBoard({
            agents: workspace.entries
              .filter((a) => !a.archivedAt)
              .map((a) => ({
                id: a.profile.id,
                name: a.profile.name,
                primaryThreadId: a.primaryThreadId,
                threadIds: a.threadIds,
                profile: a.profile,
              })),
            threads,
            workspaceEnvironmentId: workspace.environmentId,
            // Sync off means every agent's conversation is its primary thread here.
            live: syncTargetId !== null ? syncStatus.live : {},
            localEnvironmentId: primaryEnvironmentId,
            pendingCheckIns: pendingByAgent,
            nowMs: Date.parse(`${nowMinute}:00Z`),
          })
        : [],
    [
      workspace.ready,
      workspace.environmentId,
      workspace.entries,
      threads,
      syncTargetId,
      syncStatus.live,
      primaryEnvironmentId,
      pendingByAgent,
      nowMinute,
    ],
  );
  const primaryConversation = conversations.find((t) => t.id === selectedRecord?.primaryThreadId);
  // Leftover copies from earlier transfers. With sync on, nothing is offered until the live and
  // copy pair is known, so the current copy is never mistaken for a leftover.
  const copyPair =
    selected &&
    (syncStatus.pairing?.local === workspace.environmentId ||
      syncStatus.pairing?.remote === workspace.environmentId)
      ? (syncStatus.pairing?.copies[selected.id] ?? null)
      : null;
  const oldCopyIds =
    selected && workspace.environmentId && !(syncTargetId !== null && syncStatus.pairing === null)
      ? selectOldTransferCopies({
          threadIds: conversations.map((t) => t.id),
          primaryThreadId: selectedRecord?.primaryThreadId,
          pair: copyPair,
        })
      : [];
  const archiveOldCopies = async () => {
    const targetEnvironmentId = workspace.environmentId;
    if (!targetEnvironmentId || oldCopyIds.length === 0) return;
    const count = oldCopyIds.length;
    if (
      !window.confirm(
        `Archive ${count} old ${count === 1 ? "copy" : "copies"}? They can be restored from Archived Threads.`,
      )
    )
      return;
    setBusy(true);
    setError(null);
    let failed = 0;
    for (const id of oldCopyIds) {
      const result = await archiveThread(scopeThreadRef(targetEnvironmentId, ThreadId.make(id)));
      if (result._tag === "Failure") failed += 1;
    }
    setBusy(false);
    if (failed > 0) {
      setError(
        `${failed} of ${count} old ${count === 1 ? "copy" : "copies"} could not be archived. A copy that is still running cannot be archived yet.`,
      );
    }
  };
  const newAgent = () => {
    setAgentView("details");
    setEditing({
      id: randomUUID(),
      name: "",
      description: "",
      instructions: "",
      color: AGENT_COLORS[agents.length % AGENT_COLORS.length]!,
      pinned: true,
      projectKey: "",
      // A new agent is meant to get on with its work unattended. Supervised is one choice away.
      runtimeMode: "full-access",
      modelSelection: null,
    });
  };
  // With Director 2.0, a conversation opened from Today or Work stays beside the board.
  const showConversation = () => {
    setMode("agent");
    if (director2On && AGENT_PEEK_VIEWS.has(agentView)) setAgentPeek("side");
    else setAgentView("conversation");
  };
  // `created` is the record of an agent saved a moment ago, before it shows up in the list. Such
  // an agent is also given its first turn, so it starts working without being spoken to.
  const start = async (agent: AgentProfile, separate = false, created?: WorkspaceAgent) => {
    if (!workspace.environmentId || !workspace.ready) {
      setError("Connect to your agent workspace first.");
      return;
    }
    if (!separate) opened.current = agent.id;
    const record = created ?? workspace.entries.find((a) => a.profile.id === agent.id);
    if (!record) return;
    // With sync on, an agent's conversation continues wherever it was last replied to.
    const live = syncTargetId !== null ? syncStatus.live[agent.id] : undefined;
    if (!separate && live) {
      assign(sessionKey(live.environmentId, live.threadId), agent.id);
      showConversation();
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams({
          environmentId: live.environmentId,
          threadId: ThreadId.make(live.threadId),
        }),
      });
      return;
    }
    if (!separate && record.primaryThreadId) {
      // Reopen the conversation this agent was last showing, if it still has a tab.
      const reopenId =
        resolveRememberedConversation({
          remembered:
            useWorkbenchPreferences.getState().lastConversations[
              sessionKey(workspace.environmentId, agent.id)
            ],
          tabIds: [
            record.primaryThreadId,
            ...(record.threadIds ?? []).filter((id) =>
              threads.some(
                (t) => t.id === id && t.environmentId === workspace.environmentId && !t.archivedAt,
              ),
            ),
          ],
          primaryThreadId: record.primaryThreadId,
        }) ?? record.primaryThreadId;
      assign(sessionKey(workspace.environmentId, reopenId), agent.id);
      showConversation();
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams({
          environmentId: workspace.environmentId,
          threadId: ThreadId.make(reopenId),
        }),
      });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      let projectId = projects.find(
        (p) =>
          p.environmentId === workspace.environmentId &&
          projectKey(p.environmentId, p.id) === agent.projectKey,
      )?.id;
      if (!projectId) {
        if (agent.projectKey)
          throw new Error(
            "This agent’s selected project is unavailable. Choose another project or Personal Workspace.",
          );
        const scratch = await ensureScratch({ environmentId: workspace.environmentId, input: {} });
        if (scratch._tag === "Failure") throw new Error("Could not prepare a personal workspace.");
        projectId = scratch.value.projectId;
      }
      const defaultProvider = providerEntries.find((entry) => entry.enabled && entry.isAvailable);
      const defaultModel =
        defaultProvider?.models.find((model) => model.isDefault)?.slug ??
        defaultProvider?.models[0]?.slug;
      const chosen =
        agent.modelSelection ??
        config?.settings.defaultModelSelection ??
        (defaultProvider && defaultModel
          ? { instanceId: defaultProvider.instanceId, model: defaultModel }
          : null);
      if (!chosen) {
        setEditing(agent);
        throw new Error("Choose a model for this agent.");
      }
      const threadId = ThreadId.make(separate ? randomUUID() : `agent:${agent.id}`);
      const result = await persistThread({
        environmentId: workspace.environmentId,
        input: {
          ...(!separate ? { commandId: CommandId.make(`agent-primary-create:${agent.id}`) } : {}),
          threadId,
          projectId,
          title: agent.name,
          modelSelection: chosen,
          runtimeMode: agent.runtimeMode === "inherit" ? "approval-required" : agent.runtimeMode,
          prepareAgentWorkspace: true,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        },
      });
      if (result._tag === "Failure")
        throw new Error("Could not open the conversation. No task was submitted.");
      await workspace.save({
        ...record,
        primaryThreadId: record.primaryThreadId ?? threadId,
        threadIds: [...(record.threadIds ?? []), threadId],
      });
      assign(sessionKey(workspace.environmentId, threadId), agent.id);
      setAgentView("conversation");
      setMode("agent");
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams({ environmentId: workspace.environmentId, threadId }),
      });
      const kickoff = created && !separate ? agentKickoffMessage(agent) : null;
      if (kickoff) {
        const started = await startTurn({
          environmentId: workspace.environmentId,
          input: {
            threadId,
            message: {
              messageId: MessageId.make(`agent-kickoff:${agent.id}`),
              role: "user",
              text: kickoff,
              attachments: [],
            },
            modelSelection: chosen,
            runtimeMode: agent.runtimeMode === "inherit" ? "approval-required" : agent.runtimeMode,
            interactionMode: "default",
          },
        });
        if (started._tag === "Failure")
          throw new Error("The agent was created but could not be started. Send it a message.");
      }
    } catch (e) {
      opened.current = null;
      setAgentView("details");
      setError(e instanceof Error ? e.message : "Could not open conversation.");
    } finally {
      setBusy(false);
    }
  };

  // A remembered conversation whose agent has since been deleted opens Tasks instead of
  // another agent's chat.
  useEffect(() => {
    if (
      workspace.ready &&
      agentView === "conversation" &&
      selectedAgentId !== null &&
      !agents.some((a) => a.id === selectedAgentId)
    )
      setAgentView("tasks");
  }, [workspace.ready, agentView, selectedAgentId, agents, setAgentView]);

  // The tab strip above a conversation asks for a new chat here, so thread creation stays in `start`.
  // A conversation can be open on a different machine from the one this tab last worked in; the
  // request then switches the tab to that machine and runs once its agents have loaded.
  const pendingConversation = useRef<NewAgentConversationRequest | null>(null);
  const startRequestedConversation = (request: NewAgentConversationRequest) => {
    const agent = agents.find((a) => a.id === request.agentId);
    if (!agent) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not start a new conversation",
          description: "This agent was not found on that machine. Refresh and try again.",
        }),
      );
      request.done();
      return;
    }
    void start(agent, true).finally(request.done);
  };
  const newConversationFromEvent = useEffectEvent((event: Event) => {
    const request = (event as CustomEvent<NewAgentConversationRequest>).detail;
    if (busy || pendingConversation.current !== null) {
      request.done();
      return;
    }
    if (request.environmentId !== workspace.environmentId) {
      if (!connectedIds.some((id) => id === request.environmentId)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not start a new conversation",
            description: "That machine is not connected right now.",
          }),
        );
        request.done();
        return;
      }
      pendingConversation.current = request;
      selectAgentEnvironment(request.environmentId);
      return;
    }
    startRequestedConversation(request);
  });
  const runPendingConversation = useEffectEvent(() => {
    const request = pendingConversation.current;
    if (!request || !workspace.ready || workspace.environmentId !== request.environmentId) return;
    pendingConversation.current = null;
    startRequestedConversation(request);
  });
  useEffect(() => {
    runPendingConversation();
  }, [workspace.ready, workspace.environmentId]);
  useEffect(() => {
    const onRequest = (event: Event) => newConversationFromEvent(event);
    window.addEventListener(NEW_AGENT_CONVERSATION_EVENT, onRequest);
    return () => window.removeEventListener(NEW_AGENT_CONVERSATION_EVENT, onRequest);
  }, []);

  const opened = useRef<string | null>(null);
  const openFromEffect = useEffectEvent(() => {
    if (selected) void start(selected);
  });
  useEffect(() => {
    if (!railOnly || !workspace.ready || !selected) return;
    if (opened.current === selected.id) return;
    openFromEffect();
  }, [railOnly, workspace.ready, selected]);

  // Main is the Director's agent; its settings say which one.
  const directorQuery = useEnvironmentQuery(
    workspace.environmentId && workspace.connected
      ? serverEnvironment.directorSnapshot({ environmentId: workspace.environmentId, input: {} })
      : null,
  );
  const director = directorQuery.data;
  // While enabled, the board alone names Main, including its loading and unset states.
  const boardQuery = useDirectorBoard(
    workspace.connected ? workspace.environmentId : null,
    director2.supported && (director2On || agentView === "first-run"),
  );
  const company = useWorkbenchStore((s) => s.company);
  const setCompany = useWorkbenchStore((s) => s.setCompany);
  const selectedCompanyIds = useMemo(
    () =>
      company === "All"
        ? null
        : new Set(
            workspace.entries
              .filter((a) => a.profile.org?.company === company)
              .map((a) => a.profile.id),
          ),
    [company, workspace.entries],
  );
  const companyIds = ["today", "sessions", "work", "team"].includes(agentView)
    ? selectedCompanyIds
    : null;
  const inboxBoard = useMemo(
    () => companyBoard(boardQuery.data, selectedCompanyIds),
    [boardQuery.data, selectedCompanyIds],
  );
  const board = companyIds ? inboxBoard : boardQuery.data;
  const directorCommand = useDirectorCommand(workspace.environmentId);
  const legacyDirectorAgentId = director ? director.config.agentId : undefined;
  const mainState = resolveMainAgent({
    directorAgentId:
      !workspace.ready || !director2.ready
        ? undefined
        : director2On
          ? boardQuery.data?.directorAgentId
          : legacyDirectorAgentId,
    failed:
      (director2On ? boardQuery.error !== null : directorQuery.error !== null) ||
      !workspace.connected ||
      Boolean(workspace.error),
    agents,
  });
  const mainAgent = mainState.kind === "ready" ? mainState.agent : null;
  const mainRecord = mainAgent
    ? workspace.entries.find((a) => a.profile.id === mainAgent.id)
    : undefined;
  // Agents nobody has used for two weeks, offered for archiving in one step from Manage.
  const unusedAgents = useMemo(
    () =>
      workspace.ready && workspace.environmentId
        ? findUnusedAgents({
            agents: workspace.entries,
            threads: threads.filter((t) => t.environmentId === workspace.environmentId),
            keepAgentIds: [mainAgent?.id, director?.config.agentId, board?.directorAgentId].filter(
              (id): id is string => typeof id === "string",
            ),
            now: Date.parse(`${nowMinute}:00Z`),
          })
        : [],
    [
      workspace.ready,
      workspace.environmentId,
      workspace.entries,
      threads,
      mainAgent?.id,
      director,
      board?.directorAgentId,
      nowMinute,
    ],
  );
  // Resolves to how many could not be archived. The first run lists them on screen, so it skips
  // the confirmation.
  const archiveUnusedAgents = async ({ confirm = true }: { confirm?: boolean } = {}) => {
    const count = unusedAgents.length;
    if (count === 0) return 0;
    const names = unusedAgents.map((a) => agentName(a.profile.name)).join(", ");
    if (
      confirm &&
      !window.confirm(
        `Archive ${count} ${count === 1 ? "agent" : "agents"} nobody has used for two weeks?\n\n${names}\n\nTheir history and settings are kept. Restore any of them from Archived Agents.`,
      )
    )
      return 0;
    setBusy(true);
    setError(null);
    const archivedAt = new Date().toISOString();
    let failed = 0;
    for (const agent of unusedAgents) {
      await workspace.save({ ...agent, archivedAt }).catch(() => {
        failed += 1;
      });
    }
    setBusy(false);
    if (failed > 0) {
      setError(
        `${failed} of ${count} ${count === 1 ? "agent" : "agents"} could not be archived. Try again; the rest are archived.`,
      );
    }
    return failed;
  };
  // Main stays chosen while it has no agent yet, so Tasks and Make then cover every channel.
  const [mainPicked, setMainPicked] = useState(false);
  const isMain = mainAgent ? selected?.id === mainAgent.id : mainPicked;
  // The feed belongs above Main's own conversations, not above a task opened from it.
  const routedThread = parseThreadPath(useLocation({ select: (location) => location.pathname }));
  // Pinned channels first, otherwise in the order they were made.
  const channels = agents
    .filter((a) => a.id !== mainAgent?.id)
    .toSorted((a, b) => Number(b.pinned) - Number(a.pinned));
  const liveEntries = useMemo(
    () => workspace.entries.filter((a) => !a.archivedAt),
    [workspace.entries],
  );
  const assignedHere = useMemo(
    () =>
      Object.entries(assignments).flatMap(([key, agentId]) => {
        try {
          const [environment, threadId] = JSON.parse(key) as [string, string];
          return environment === workspace.environmentId ? [{ threadId, agentId }] : [];
        } catch {
          return [];
        }
      }),
    [assignments, workspace.environmentId],
  );
  const owners = useMemo(
    () =>
      agentThreadOwners(
        liveEntries.map((a) => ({
          id: a.profile.id,
          name: a.profile.name,
          primaryThreadId: a.primaryThreadId,
          threadIds: a.threadIds,
        })),
        assignedHere,
      ),
    [liveEntries, assignedHere],
  );
  const taskThreads = useMemo(
    () => threads.filter((t) => t.environmentId === workspace.environmentId).map(taskThreadOf),
    [threads, workspace.environmentId],
  );
  const shellById = useMemo(
    () =>
      new Map(
        threads
          .filter((t) => t.environmentId === workspace.environmentId)
          .map((t) => [t.id as string, t]),
      ),
    [threads, workspace.environmentId],
  );
  // Counted across every environment, like the thread list this line opens.
  const ownThreadsWaiting = useMemo(
    () =>
      countOwnThreadsWaiting(
        threads.map((thread) => ({ ...thread, createdBy: thread.source.createdBy })),
      ),
    [threads],
  );
  const setSidebarThreadStatusFilter = useUiStateStore((s) => s.setSidebarThreadStatusFilter);
  const taskThreadById = useMemo(
    () => new Map(taskThreads.map((t) => [t.id as string, t])),
    [taskThreads],
  );
  const directorAgentId =
    (director2On ? board?.directorAgentId : null) ?? director?.config.agentId ?? null;
  // Tasks are built on the server, so every device shows the same list. Conversations filed under
  // an agent on this device go along so they count for that agent here too.
  const [completedLimit, setCompletedLimit] = useState(AGENT_TASKS_COMPLETED_PAGE);
  // An older server has no Tasks list; it is never asked, and Tasks says to update it.
  const tasksSupport = useAgentTasksSupport(workspace.environmentId);
  const tasksUnsupported = tasksSupport === "unsupported";
  const tasksQuery = useEnvironmentQuery(
    workspace.environmentId && workspace.connected && tasksSupport === "supported"
      ? serverEnvironment.agentTasksLive({
          environmentId: workspace.environmentId,
          input: { assignments: assignedHere, completedLimit },
        })
      : null,
  );
  // A wider page of Completed is a new subscription; the list on screen stays until it arrives.
  const [heldTasks, setHeldTasks] = useState<{
    readonly key: string;
    readonly value: AgentTasksState;
  } | null>(null);
  const tasksKey = `${workspace.environmentId}:${completedLimit}`;
  const liveTasks = tasksQuery.data ?? (heldTasks?.key === tasksKey ? heldTasks.value : null);
  const baseTasks = useMemo(() => {
    const sections = liveTasks?.sections;
    if (!sections || !companyIds) return sections ?? null;
    const matches = (item: (typeof sections.working)[number]) =>
      !!item.agentId && companyIds.has(item.agentId);
    return {
      "needs-you": sections["needs-you"].filter(matches),
      ready: sections.ready.filter(matches),
      working: sections.working.filter(matches),
      completed: sections.completed.filter(matches),
      scheduled: sections.scheduled.filter(matches),
    };
  }, [liveTasks, companyIds]);
  const mainFeedTasks = useMemo(
    () => ({ needsYou: baseTasks?.["needs-you"] ?? [], ready: baseTasks?.ready ?? [] }),
    [baseTasks],
  );
  const profilesById = useMemo(
    () => new Map(workspace.entries.map((agent) => [agent.profile.id, agent.profile])),
    [workspace.entries],
  );
  const { keys: notNowKeys } = useNotNow(workspace.environmentId);
  const notNowEntries = useInboxState(workspace.environmentId).notNow;
  // The rail and Tasks badges count what Tasks shows: nothing put off with Not Now, and each
  // sign-in, spend or secret once (as its approval card, added below).
  const { approvals: allApprovals } = useAgentApprovals(
    workspace.environmentId,
    workspace.connected,
  );
  const approvals = useMemo(
    () =>
      companyIds
        ? allApprovals.filter((a) => a.agentId && companyIds.has(a.agentId))
        : allApprovals,
    [allApprovals, companyIds],
  );
  const countsByAgent = useMemo(() => {
    const counts = countTasksByAgent(
      baseTasks && {
        "needs-you": withoutAccessItems(baseTasks["needs-you"]),
        working: baseTasks.working,
      },
      notNowKeys,
    );
    for (const approval of approvals) {
      if (!approval.agentId) continue;
      const entry = counts.get(approval.agentId) ?? { needs: 0, working: 0 };
      entry.needs += 1;
      counts.set(approval.agentId, entry);
    }
    return counts;
  }, [baseTasks, notNowKeys, approvals]);
  const directorCallLive = useDirectorCallLive(workspace.environmentId);
  const avatarStates = useMemo(
    () =>
      deriveAgentAvatarStates({
        counts: countsByAgent,
        working: baseTasks?.working ?? [],
        board: board ?? null,
        directorAgentId,
        directorCallLive,
      }),
    [countsByAgent, baseTasks, board, directorAgentId, directorCallLive],
  );
  const mainThreadId = mainRecord?.primaryThreadId ?? null;
  const updates = useMemo(
    () =>
      workspace.ready && workspace.environmentId
        ? collectAgentUpdates({
            environmentId: workspace.environmentId,
            threads: taskThreads,
            owners,
            directorAgentId,
            mainThreadId,
          })
        : [],
    [workspace.ready, workspace.environmentId, taskThreads, owners, directorAgentId, mainThreadId],
  );
  const madeItems = useMemo(
    () =>
      agentView === "make" && workspace.environmentId
        ? buildMadeItems({
            environmentId: workspace.environmentId,
            threads: taskThreads,
            owners,
            directorAgentId,
          })
        : [],
    [agentView, workspace.environmentId, taskThreads, owners, directorAgentId],
  );
  // Tasks and Make start on everything for Main and on the channel itself for a channel.
  const [allChannelsBy, setAllChannelsBy] = useState<Readonly<Record<string, boolean>>>({});
  const scopeAgent = isMain && !mainAgent ? null : (selected ?? null);
  const allChannels = scopeAgent
    ? (allChannelsBy[scopeAgent.id] ?? scopeAgent.id === mainAgent?.id)
    : true;
  const setAllChannels = (value: boolean) => {
    if (scopeAgent) setAllChannelsBy((current) => ({ ...current, [scopeAgent.id]: value }));
  };
  const manageMenu = useRef<HTMLDetailsElement>(null);
  const compactRail = useClientSettings((settings) => settings.workspaceInboxEnabled);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Manage is a pop-up menu on a phone and beside the workspace sidebar; choosing from it closes
  // it. In a column of its own it stays open.
  const closeManageMenu = () => {
    if (manageMenu.current && (compactRail || window.matchMedia("(max-width: 700px)").matches))
      manageMenu.current.open = false;
  };
  useEffect(() => {
    if (!compactRail) return;
    const closeOutside = (event: PointerEvent) => {
      const menu = manageMenu.current;
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target))
        menu.open = false;
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [compactRail]);
  const [sessionQuestionId, setSessionQuestionId] = useState<string | null>(null);
  const sessionQuestion = sessionQuestionId
    ? board?.items.find((item) => item.id === sessionQuestionId && item.state === "needs_owner")
    : null;
  const showView = (view: typeof agentView) => {
    setEditing(null);
    setError(null);
    setCampaignFocus(null);
    setSessionQuestionId(null);
    setAgentView(view);
    closeManageMenu();
  };
  const selectChannel = (id: string) => {
    setMainPicked(false);
    setEditing(null);
    setError(null);
    // Chat follows the choice; Tasks and Make stay and change their scope.
    if (agentView === "tasks" || agentView === "make") return selectAgent(id);
    const agent = agents.find((a) => a.id === id);
    // On the board, an agent's chat opens beside it.
    if (director2On && agent && AGENT_PEEK_VIEWS.has(agentView)) {
      selectAgent(id);
      void start(agent);
      return;
    }
    // Choosing the agent already shown goes back to its own conversation, wherever the chat is.
    if (agent && id === selected?.id) void start(agent);
    selectAgent(id);
    setAgentView("conversation");
  };
  const openMain = () => {
    if (mainAgent) return selectChannel(mainAgent.id);
    setMainPicked(true);
    showView("first-run");
  };
  const showChat = () => {
    if (isMain && !mainAgent) return showView("first-run");
    showView("conversation");
    // Chat is the agent's own conversation, also after a task or update opened another one.
    if (selected) void start(selected);
  };
  // Opens a task's conversation in Chat, under the agent it works for.
  const openTask = (target: OpenTarget, agentId: string | null) => {
    const beside = director2On && AGENT_PEEK_VIEWS.has(agentView);
    const owner = agentId ? agents.find((a) => a.id === agentId) : undefined;
    if (owner && !beside) selectAgent(owner.id);
    // The conversation is chosen here, so the effect that opens an agent's own chat stays out.
    // oxlint-disable-next-line react/immutability -- A ref written from a click handler, never during render.
    opened.current = owner?.id ?? selected?.id ?? null;
    setEditing(null);
    setError(null);
    showConversation();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({
        environmentId: target.environmentId as EnvironmentId,
        threadId: ThreadId.make(target.threadId),
      }),
    });
  };
  // On the board no agent is open, so the rail marks none, or the one whose chat is beside it.
  const railShows = (id: string | null, shown: boolean) =>
    director2On && AGENT_PEEK_VIEWS.has(agentView)
      ? agentPeek !== null && !!routedThread && owners.get(routedThread.threadId) === id
      : shown;
  const railStatus = (agent: AgentProfile) => {
    const counts = countsByAgent.get(agent.id);
    if (counts?.needs) return `${counts.needs} ${counts.needs === 1 ? "needs" : "need"} you`;
    if (counts?.working) return "Working";
    // The Director's job, not its old profile text, which predates Director 2.0.
    if (director2On && agent.id === mainAgent?.id) return DIRECTOR_ROLE;
    return agent.description || "Ready for your next task";
  };
  const needsYouTotal = useMemo(
    () =>
      splitNotNow(withoutAccessItems(baseTasks?.["needs-you"] ?? []), notNowKeys).shown.length +
      approvals.length,
    [baseTasks, notNowKeys, approvals],
  );
  // The feed belongs above Main's own conversations, so Main's thread is open whenever it shows.
  const showMainFeed = Boolean(
    !director2On &&
    railOnly &&
    isMain &&
    mainAgent &&
    workspace.environmentId &&
    (baseTasks || tasksUnsupported) &&
    routedThread?.environmentId === workspace.environmentId &&
    owners.get(routedThread.threadId) === mainAgent.id,
  );
  // The latest brief is available in Manage > Brief and Alerts and above the legacy Main chat.
  const showBrief = showMainFeed || (director2On && agentView === "updates");
  const mainThreadState = useEnvironmentThread(
    showBrief ? workspace.environmentId : null,
    showBrief && mainThreadId ? ThreadId.make(mainThreadId) : null,
  );
  const mainMessages = Option.getOrNull(mainThreadState.data)?.messages;
  const brief = useMemo(() => (mainMessages ? latestBrief(mainMessages) : null), [mainMessages]);
  // The Tasks badge counts what Tasks opens on: everything, or this channel's own.
  const needsYouInScope =
    allChannels || !scopeAgent ? needsYouTotal : (countsByAgent.get(scopeAgent.id)?.needs ?? 0);
  const switcherValue = isMain ? "main" : (selected?.id ?? "main");
  // With Director 2.0 on, the team board and check-ins are part of Work.
  const manageViews: ReadonlyArray<{ view: AgentView; label: string; Icon: typeof Crown }> =
    director2On
      ? [
          { view: "schedules", label: "Schedules", Icon: CalendarClock },
          { view: "campaigns", label: "Campaigns", Icon: Megaphone },
          { view: "make", label: "Made by Agents", Icon: SquarePen },
          { view: "accounts", label: "Accounts & Keys", Icon: KeyRound },
          { view: "updates", label: "Brief and Alerts", Icon: BellRing },
          { view: "switches", label: "Director Switches", Icon: ToggleRight },
        ]
      : [
          { view: "schedules", label: "Schedules", Icon: CalendarClock },
          { view: "campaigns", label: "Campaigns", Icon: Megaphone },
          { view: "accounts", label: "Accounts & Keys", Icon: KeyRound },
          { view: "computers", label: "Computers", Icon: Monitor },
          { view: "updates", label: "Updates", Icon: BellRing },
          { view: "board", label: "Team board", Icon: LayoutGrid },
          { view: "checkins", label: "Check-ins", Icon: Inbox },
        ];

  const mainLabel = director2On ? "Director" : "Main";
  // Director 2.0's other pages cover the whole team, so there the menu names an agent only while
  // its conversation is open beside the page.
  const peekedAgent =
    agentPeek !== null && routedThread
      ? agents.find((agent) => agent.id === owners.get(routedThread.threadId))
      : undefined;
  const pickerLabel =
    director2On && agentView !== "conversation" && agentView !== "details"
      ? peekedAgent
        ? peekedAgent.id === mainAgent?.id
          ? mainLabel
          : agentName(peekedAgent.name)
        : "All Agents"
      : isMain || !selected
        ? mainLabel
        : agentName(selected.name);
  const titleRepeatsPicker =
    compactRail && agentView !== "first-run" && agentView !== "switches" ? "" : undefined;
  const showMoreCompleted = () => {
    const next = completedLimit + AGENT_TASKS_COMPLETED_PAGE;
    if (liveTasks) setHeldTasks({ key: `${workspace.environmentId}:${next}`, value: liveTasks });
    setCompletedLimit(next);
  };

  // Director 2.0: Today, Work, Team and Computers.
  const teamVisible = !railOnly && director2On && agentView === "team" && workspace.connected;
  // The ordinary thread list and Tasks both omit the background planner.
  const teamThreads = useAtomValue(
    teamVisible && workspace.environmentId
      ? environmentThreadShells.environmentThreadIndexAtom(workspace.environmentId)
      : NO_TEAM_THREADS,
  );
  const teamReports = useAllCheckIns(workspace.environmentId, workspace.connected, teamVisible);
  const [teamAgentId, setTeamAgentId] = useState<string | null>(null);
  const [workFilter, setWorkFilter] = useState<string | null>(null);
  const companyTeam = companyIds ? agents.filter((a) => companyIds.has(a.id)) : agents;
  const workFilterAgent = companyTeam.find((a) => a.id === workFilter) ?? null;
  const agentNames = useMemo(
    () =>
      new Map(workspace.entries.map((agent) => [agent.profile.id, agentName(agent.profile.name)])),
    [workspace.entries],
  );
  useOutcomeChips({
    environmentId: director2On ? workspace.environmentId : null,
    directorThreadId: mainRecord?.primaryThreadId ?? null,
    board,
    names: agentNames,
    nowMs: Date.parse(`${nowMinute}:00Z`),
    onOpenToday: () => showView("today"),
  });
  const { done: voiceAsksDone, markDone: markVoiceAskDone } = useVoiceAsksDone(
    workspace.environmentId,
  );
  const pendingVoiceAsks = useMemo(
    () =>
      inboxBoard
        ? voiceAsks(inboxBoard.recentEvents, voiceAsksDone, Date.parse(`${nowMinute}:00Z`))
        : [],
    [inboxBoard, voiceAsksDone, nowMinute],
  );
  const { aside: suggestionsAside } = useSuggestionsAside(workspace.environmentId);
  const staleRequestOlderAfterDays = useStaleRequestOlderAfterDays(workspace.environmentId);
  const triage = useMemo(
    () =>
      triageNeeds(
        splitNotNow(withoutAccessItems(baseTasks?.["needs-you"] ?? []), notNowKeys).shown,
        Date.parse(`${nowMinute}:00Z`),
        staleRequestOlderAfterDays,
      ),
    [baseTasks, notNowKeys, nowMinute, staleRequestOlderAfterDays],
  );
  const todayInbox = useMemo(() => {
    const matches = (row: { agentId: string | null }) =>
      !selectedCompanyIds || (row.agentId !== null && selectedCompanyIds.has(row.agentId));
    return calmInbox({
      board: inboxBoard,
      nowMs: Date.parse(nowMinute + ":00Z"),
      notNow: notNowEntries,
      aside: suggestionsAside,
      approvals: approvals.filter(matches),
      tasks: triage.decide.filter(matches),
      voice: pendingVoiceAsks,
      foldCheckIns: true,
    });
  }, [
    inboxBoard,
    selectedCompanyIds,
    nowMinute,
    notNowEntries,
    suggestionsAside,
    approvals,
    triage,
    pendingVoiceAsks,
  ]);
  const focusedDecisionKey = useWorkbenchStore((s) => s.focusedDecisionKey);
  const focusHiddenByCompany = useMemo(() => {
    if (!focusedDecisionKey || company === "All" || !board) return false;
    const inFiltered =
      todayInbox.decisions.some((entry) => entry.key === focusedDecisionKey) ||
      todayInbox.handling.some((item) => item.id === focusedDecisionKey) ||
      todayInbox.later.some((item) => item.id === focusedDecisionKey);
    if (inFiltered) return false;
    return (
      board.items.some((item) => item.id === focusedDecisionKey) ||
      (board.waitingOnYou?.externalQuestions ?? []).some(
        (q) => `externalInbox:${q.id}` === focusedDecisionKey,
      ) ||
      (board.waitingOnYou?.pullRequests ?? []).some(
        (pr) => `pr:${pr.url}` === focusedDecisionKey,
      ) ||
      approvals.some((a) => `approval:${a.id}` === focusedDecisionKey) ||
      triage.decide.some((t) => `task:${t.key}` === focusedDecisionKey)
    );
  }, [focusedDecisionKey, company, board, todayInbox, approvals, triage]);
  useEffect(() => {
    if (focusHiddenByCompany) setCompany("All");
  }, [focusHiddenByCompany, setCompany]);
  const callDirector = <CallDirectorButton environmentId={workspace.environmentId} />;
  const addOutcome = async (text: string) => {
    const added = await directorCommand.run(outcomeFromText(text), {
      key: "today-outcome",
      success: "Added. The Director is planning it.",
      failure: "Could not add it",
    });
    return added !== null;
  };
  const askDirector = async (text: string): Promise<boolean> => {
    if (!workspace.environmentId || !mainAgent || !mainRecord) return false;
    setError(null);
    try {
      const threadId = ThreadId.make(mainRecord.primaryThreadId ?? `agent:${mainAgent.id}`);
      const existing = threads.find(
        (t) => t.environmentId === workspace.environmentId && t.id === threadId,
      );
      const defaultProvider = providerEntries.find((entry) => entry.enabled && entry.isAvailable);
      const defaultModel =
        defaultProvider?.models.find((model) => model.isDefault)?.slug ??
        defaultProvider?.models[0]?.slug;
      const chosen =
        existing?.modelSelection ??
        mainAgent.modelSelection ??
        config?.settings.defaultModelSelection ??
        (defaultProvider && defaultModel
          ? { instanceId: defaultProvider.instanceId, model: defaultModel }
          : null);
      if (!chosen) {
        setEditing(mainAgent);
        setError("Choose a model for the Director.");
        return false;
      }
      const runtimeMode =
        mainAgent.runtimeMode === "inherit" ? "approval-required" : mainAgent.runtimeMode;
      if (!existing) {
        let projectId = projects.find(
          (project) =>
            project.environmentId === workspace.environmentId &&
            projectKey(project.environmentId, project.id) === mainAgent.projectKey,
        )?.id;
        if (!projectId) {
          const scratch = await ensureScratch({
            environmentId: workspace.environmentId,
            input: {},
          });
          if (scratch._tag === "Failure") {
            setError("Could not prepare a personal workspace.");
            return false;
          }
          projectId = scratch.value.projectId;
        }
        const created = await persistThread({
          environmentId: workspace.environmentId,
          input: {
            commandId: CommandId.make(`agent-primary-create:${mainAgent.id}`),
            threadId,
            projectId,
            title: mainAgent.name,
            modelSelection: chosen,
            runtimeMode,
            prepareAgentWorkspace: true,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          },
        });
        if (created._tag === "Failure") {
          setError("Could not open the Director’s conversation.");
          return false;
        }
        const existingThreadIds = mainRecord.threadIds ?? [];
        await workspace.save({
          ...mainRecord,
          primaryThreadId: mainRecord.primaryThreadId ?? threadId,
          threadIds: existingThreadIds.includes(threadId)
            ? existingThreadIds
            : [...existingThreadIds, threadId],
        });
        assign(sessionKey(workspace.environmentId, threadId), mainAgent.id);
      }
      const started = await startTurn({
        environmentId: workspace.environmentId,
        input: {
          threadId,
          message: {
            messageId: MessageId.make(randomUUID()),
            role: "user",
            text,
            attachments: [],
          },
          modelSelection: chosen,
          runtimeMode,
          interactionMode: "default",
        },
      });
      if (started._tag === "Failure") {
        setError("Could not send that message to the Director.");
        return false;
      }
      openConversation({ environmentId: workspace.environmentId, id: threadId });
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not message the Director.");
      return false;
    }
  };
  const setup = useDirector2Setup({
    environmentId: workspace.environmentId,
    connected: workspace.connected,
    settings: director2.value,
    board,
    command: directorCommand,
    agents: liveEntries,
    setupOpen: agentView === "first-run",
    onTurnedOn: () => setAgentView("today"),
    onTurnedOff: () => setAgentView("tasks"),
  });

  const saveEditing = async (draft: AgentProfile) => {
    try {
      const isNew = !agents.some((a) => a.id === draft.id);
      const saved = await workspace.saveProfile(draft);
      setEditing(null);
      if (isNew && agentKickoffMessage(draft)) await start(draft, false, saved);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save agent.");
    }
  };
  const openConversation = (t: { environmentId: EnvironmentId; id: ThreadId }) => {
    setAgentView("conversation");
    setMode("agent");
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId: t.environmentId, threadId: t.id }),
    });
  };
  const archiveAgent = () => {
    if (
      selected &&
      selectedRecord &&
      window.confirm(
        `Archive ${selected.name}? Its history and settings are preserved and can be restored.`,
      )
    )
      void workspace
        .save({ ...selectedRecord, archivedAt: new Date().toISOString() })
        .catch((e) => setError(e.message));
  };
  // One agent's page; Director 2.0 adds its work limits under the header.
  const agentDetails = (agent: AgentProfile, extra?: ReactNode) => (
    <AgentDetails
      workspace={workspace}
      environmentId={environmentId}
      selected={agent}
      selectedRecord={selectedRecord}
      busy={busy}
      conversations={conversations}
      primaryConversation={primaryConversation}
      oldCopyCount={oldCopyIds.length}
      providerEntries={providerEntries}
      syncOn={syncTargetId !== null}
      saveAgent={saveAgent}
      onEdit={() => setEditing(agent)}
      onStart={(separate) => void start(agent, separate)}
      onReturnToWorkspace={() => setMode("thread")}
      onOpenConversation={openConversation}
      onArchiveOldCopies={() => void archiveOldCopies()}
      onArchive={archiveAgent}
      onReviewCheckIns={() => setAgentView(director2On ? "work" : "checkins")}
      onMoved={() => {
        void workspace.refresh();
        window.dispatchEvent(new Event(AGENTS_CHANGED_EVENT));
      }}
      plain={
        director2On
          ? {
              role: agent.id === mainAgent?.id ? DIRECTOR_ROLE : null,
              voice: director2.value.voiceDirectorCall,
            }
          : undefined
      }
    >
      {extra}
    </AgentDetails>
  );

  // Bringing agents in from Grok Bot or this browser; under Advanced with Director 2.0 on.
  const importers = (
    <>
      <GrokBotMigration importToServer={workspace.importAgents} />
      {workspace.ready &&
        workspace.isPrimary &&
        localAgents.some((a) => !workspace.entries.some((e) => e.profile.id === a.id)) && (
          <button
            type="button"
            onClick={() => void workspace.migrateLocal().catch((e) => setError(e.message))}
          >
            Bring Existing Agents Into This Workspace
          </button>
        )}
    </>
  );

  // The list of agents: a column of its own, or a menu on the bar beside the workspace sidebar.
  const agentNav = (
    <div data-wb-agent-nav="">
      <p data-wb-eyebrow="">{mainLabel}</p>
      <button
        type="button"
        data-wb-agent-row=""
        data-wb-agent-main=""
        disabled={busy || mainState.kind === "loading" || mainState.kind === "unavailable"}
        aria-pressed={railShows(mainAgent?.id ?? null, isMain)}
        onClick={() => {
          setPickerOpen(false);
          openMain();
        }}
      >
        {mainAgent ? (
          <AgentAvatar
            agent={mainAgent}
            size={36}
            state={avatarStates.get(mainAgent.id) ?? "idle"}
          />
        ) : (
          <Crown size={20} />
        )}
        <span>
          <strong>
            {director2On ? "Director" : mainAgent ? agentName(mainAgent.name) : mainLabel}
          </strong>
          <small>
            {mainAgent
              ? director2On
                ? "Runs the Team for You"
                : railStatus(mainAgent)
              : mainState.kind === "loading"
                ? "Loading…"
                : mainState.kind === "unavailable"
                  ? "Director Status Unavailable"
                  : director2.supported
                    ? "Choose a Director Agent"
                    : "Update the Server to Choose a Director"}
          </small>
        </span>
        {mainAgent && (countsByAgent.get(mainAgent.id)?.needs ?? 0) > 0 && (
          <span data-wb-count="">
            {countsByAgent.get(mainAgent.id)?.needs}
            <span className="sr-only"> need you</span>
          </span>
        )}
      </button>
      <p data-wb-eyebrow="">{director2On ? "Agents" : "Channels"}</p>
      <ul data-wb-channel-list="" aria-label={director2On ? "Agents" : "Channels"}>
        {channels.map((a) => {
          const needs = countsByAgent.get(a.id)?.needs ?? 0;
          return (
            <li key={a.id}>
              <button
                type="button"
                data-wb-agent-row=""
                disabled={busy}
                aria-pressed={railShows(a.id, !isMain && a.id === selected?.id)}
                onClick={() => {
                  setPickerOpen(false);
                  selectChannel(a.id);
                }}
              >
                <AgentAvatar agent={a} size={32} state={avatarStates.get(a.id) ?? "idle"} />
                <span>
                  <strong>{agentName(a.name)}</strong>
                  <small>{railStatus(a)}</small>
                </span>
                {needs > 0 && (
                  <span data-wb-count="">
                    {needs}
                    <span className="sr-only"> need you</span>
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      {!agents.length && workspace.ready && (
        <p data-wb-rail-note="">A channel is an agent with its own instructions and workspace.</p>
      )}
      <button
        type="button"
        data-wb-new-channel=""
        disabled={busy}
        onClick={() => {
          setPickerOpen(false);
          newAgent();
        }}
      >
        <Plus size={15} />
        {director2On ? "New Agent" : "New Channel"}
      </button>
    </div>
  );
  const environmentPicker = !railOnly && environmentOptions.length > 1 && (
    <label data-wb-agent-environment="">
      Environment
      <select
        value={environmentId ?? ""}
        disabled={busy}
        onChange={(e) => {
          selectAgentEnvironment(e.target.value);
          setEditing(null);
          setError(null);
        }}
      >
        {environmentOptions.map((e) => (
          <option key={e.environmentId} value={e.environmentId}>
            {e.label}
            {e.environmentId === primaryEnvironmentId ? " (This Device)" : ""}
            {connectedIds.includes(e.environmentId) ? "" : " (Offline)"}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <section
      data-wb-agents=""
      data-wb-calm-workspace={agentView === "today" || agentView === "sessions" ? "" : undefined}
      data-wb-agent-rail-only={railOnly ? "true" : undefined}
      aria-label="Agent Workspace"
    >
      {(agentView !== "today" || editing) && (
        <NextDecision
          key={JSON.stringify([workspace.environmentId, company, agentView])}
          environmentId={workspace.environmentId}
          decisions={todayInbox.decisions}
          loading={boardQuery.isPending || !workspace.ready}
          unavailable={
            !!editing ||
            !director2On ||
            !workspace.connected ||
            !!workspace.error ||
            !!boardQuery.error
          }
          profiles={profilesById}
          team={companyTeam}
          command={directorCommand}
          agentNames={agentNames}
          nowMs={Date.parse(nowMinute + ":00Z")}
          onOpen={openTask}
          onVoiceAskDone={markVoiceAskDone}
        />
      )}
      <aside
        data-wb-agent-rail=""
        aria-label={director2On ? "Director and agents" : "Main and channels"}
      >
        <div data-wb-agent-heading="">
          <h1>Agents</h1>
        </div>
        <label data-wb-agent-switcher="">
          <span className="sr-only">Show</span>
          <select
            value={switcherValue}
            disabled={busy}
            onChange={(e) =>
              e.target.value === "main" ? openMain() : selectChannel(e.target.value)
            }
          >
            <option value="main">
              {mainLabel}
              {mainAgent ? ` · ${agentName(mainAgent.name)}` : ""}
            </option>
            {channels.length > 0 && (
              <optgroup label={director2On ? "Agents" : "Channels"}>
                {channels.map((a) => (
                  <option key={a.id} value={a.id}>
                    {agentName(a.name)}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
        {compactRail ? (
          <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
            <PopoverTrigger data-wb-agent-picker="">
              <span>{pickerLabel}</span>
              <ChevronDown size={15} aria-hidden />
            </PopoverTrigger>
            <PopoverPopup
              align="start"
              width="md"
              padding="compact"
              aria-label={director2On ? "Director and Agents" : "Main and Channels"}
            >
              <div data-wb-agents="" data-wb-agent-menu="">
                {agentNav}
                {environmentPicker}
                {director2On && (
                  <div data-wb-calm-rail-accounts="">
                    <AccountMeters environmentId={workspace.environmentId} />
                  </div>
                )}
              </div>
            </PopoverPopup>
          </Popover>
        ) : (
          agentNav
        )}
        {director2On && !compactRail && (
          <div data-wb-calm-rail-accounts="">
            <AccountMeters environmentId={workspace.environmentId} />
          </div>
        )}
        {compactRail ? null : environmentPicker}
        <details
          data-wb-manage=""
          ref={manageMenu}
          onKeyDown={(event) => {
            if (event.key === "Escape" && manageMenu.current?.open) {
              manageMenu.current.open = false;
              manageMenu.current.querySelector("summary")?.focus();
            }
          }}
        >
          <summary>
            <Settings2 size={15} aria-hidden />
            Manage
          </summary>
          <div data-wb-manage-items="">
            <button
              type="button"
              data-wb-phone-only=""
              disabled={busy}
              onClick={() => {
                closeManageMenu();
                newAgent();
              }}
            >
              <Plus size={15} />
              {director2On ? "New Agent" : "New Channel"}
            </button>
            {selected && !(isMain && !mainAgent) && (
              <button
                type="button"
                data-wb-phone-only=""
                onClick={() => {
                  if (isMain && mainAgent) selectAgent(mainAgent.id);
                  showView("details");
                }}
              >
                <Settings2 size={15} />
                {isMain
                  ? `${mainLabel} Agent Settings`
                  : director2On
                    ? "Agent Settings"
                    : "Channel Settings"}
              </button>
            )}
            {director2On && board && (
              <button
                type="button"
                disabled={directorCommand.pending === "board-pause"}
                onClick={() =>
                  void directorCommand.run(board.paused ? { _tag: "resume" } : { _tag: "pause" }, {
                    key: "board-pause",
                    success: board.paused ? "The Director is back on" : "The Director is paused",
                    failure: "Could not change the Director’s status",
                  })
                }
              >
                {board.paused ? "Resume Director" : "Pause All"}
              </button>
            )}
            {manageViews.map(({ view, label, Icon }) => (
              <button
                key={view}
                type="button"
                aria-pressed={agentView === view}
                onClick={() => showView(view)}
              >
                <Icon size={15} />
                {label}
                {view === "checkins" && pendingCheckIns.checkIns.length > 0 && (
                  <span data-wb-count="">
                    {pendingCheckIns.checkIns.length}
                    {pendingCheckIns.hasMore && "+"}
                    <span className="sr-only"> waiting</span>
                  </span>
                )}
              </button>
            ))}
            {!director2On && director2.supported && (
              <button
                type="button"
                aria-pressed={agentView === "first-run"}
                onClick={() => showView("first-run")}
              >
                <Sparkles size={15} aria-hidden />
                Set Up the New Director
              </button>
            )}
            {!director2On && director2.supported && (
              <button
                type="button"
                aria-pressed={agentView === "switches"}
                onClick={() => showView("switches")}
              >
                <ToggleRight size={15} aria-hidden />
                Director Switches
              </button>
            )}
            {director2On && (
              <details data-wb-manage-advanced="">
                <summary>
                  <Wrench size={15} aria-hidden />
                  Advanced
                </summary>
                <button
                  type="button"
                  aria-pressed={agentView === "first-run"}
                  onClick={() => showView("first-run")}
                >
                  Run Setup Again
                </button>
                <button
                  type="button"
                  onClick={() => {
                    closeManageMenu();
                    void setup.turnOff();
                  }}
                >
                  Turn Off the New Director
                </button>
                {importers}
              </details>
            )}
            {!director2On && unusedAgents.length > 0 && (
              <button type="button" disabled={busy} onClick={() => void archiveUnusedAgents()}>
                <Archive size={15} aria-hidden />
                Archive Unused Agents ({unusedAgents.length})
              </button>
            )}
            {!director2On && workspace.entries.some((a) => a.archivedAt) && (
              <details>
                <summary>
                  <Archive size={15} aria-hidden />
                  Archived Agents
                </summary>
                {workspace.entries
                  .filter((a) => a.archivedAt)
                  .map((a) => (
                    <button
                      key={a.profile.id}
                      type="button"
                      onClick={() =>
                        void workspace
                          .save({ ...a, archivedAt: null })
                          .catch((e) => setError(e.message))
                      }
                    >
                      Restore {agentName(a.profile.name)}
                    </button>
                  ))}
              </details>
            )}
            {!director2On && importers}
          </div>
        </details>
        {workspace.error && <p role="alert">{workspace.error}</p>}
      </aside>
      {director2On ? (
        <nav data-wb-agent-bar="" data-wb-d2-bar="" aria-label="Agent Views">
          <span data-wb-agent-bar-title="" data-wb-title-repeats={titleRepeatsPicker}>
            {agentView === "conversation" && selected && !isMain ? (
              <AgentAvatar agent={selected} size={24} />
            ) : (
              <Crown size={18} aria-hidden />
            )}
            <strong>
              {agentView === "first-run"
                ? "Set Up the Director"
                : agentView === "switches"
                  ? "Director Switches"
                  : agentView === "conversation"
                    ? isMain
                      ? "Director"
                      : selected
                        ? agentName(selected.name)
                        : "Agents"
                    : "Agents"}
            </strong>
            {board?.mode === "shadow" && <small>Suggest Mode</small>}
          </span>
          <DirectorTabs
            view={agentView}
            inbox={todayInbox}
            onSelect={(view) => {
              setTeamAgentId(null);
              showView(view);
            }}
          />
          {callDirector}
        </nav>
      ) : (
        // Setup is not about the agent last shown, so its bar names the setup instead.
        <nav data-wb-agent-bar="" aria-label="Agent views">
          {agentView === "first-run" ? (
            <span data-wb-agent-bar-title="">
              <Sparkles size={18} aria-hidden />
              <strong>Set up the Director</strong>
            </span>
          ) : (
            <>
              <span data-wb-agent-bar-title="" data-wb-title-repeats={titleRepeatsPicker}>
                {isMain ? (
                  <Crown size={18} aria-hidden />
                ) : (
                  selected && <AgentAvatar agent={selected} size={24} />
                )}
                <strong>{isMain ? "Main" : selected ? agentName(selected.name) : "Agents"}</strong>
                {isMain && mainAgent && <small>{agentName(mainAgent.name)}</small>}
              </span>
              <div data-wb-segmented="" role="group" aria-label="View">
                <button
                  type="button"
                  aria-pressed={agentView === "conversation"}
                  disabled={busy || (!selected && !isMain)}
                  onClick={showChat}
                >
                  <MessageSquare size={16} aria-hidden />
                  Chat
                </button>
                <button
                  type="button"
                  aria-pressed={agentView === "tasks"}
                  onClick={() => showView("tasks")}
                >
                  <ListChecks size={16} aria-hidden />
                  Tasks
                  {needsYouInScope > 0 && (
                    <span data-wb-count="">
                      {needsYouInScope}
                      <span className="sr-only"> need you</span>
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  aria-pressed={agentView === "make"}
                  onClick={() => showView("make")}
                >
                  <SquarePen size={16} aria-hidden />
                  Make
                </button>
              </div>
              {selected && !(isMain && !mainAgent) && (
                <button
                  type="button"
                  data-wb-agent-bar-settings=""
                  aria-label={`${agentName((isMain ? mainAgent : selected)?.name)} settings`}
                  onClick={() => {
                    if (isMain && mainAgent) selectAgent(mainAgent.id);
                    showView("details");
                  }}
                >
                  <Settings2 size={17} />
                </button>
              )}
            </>
          )}
        </nav>
      )}
      {showMainFeed && workspace.environmentId && routedThread && (
        <AgentMainFeed
          environmentId={workspace.environmentId}
          mainThreadId={routedThread.threadId}
          headline={baseTasks ? taskHeadline(baseTasks) : TASKS_NEED_SERVER_UPDATE}
          needsYou={needsYouTotal}
          updates={updates}
          threads={taskThreadById}
          owners={owners}
          tasks={mainFeedTasks}
          profiles={profilesById}
          nowMs={Date.parse(`${nowMinute}:00Z`)}
          onOpen={openTask}
          onShowTasks={() => showView("tasks")}
        >
          <AgentApprovalCards environmentId={workspace.environmentId} approvals={approvals} />
          {brief && (
            <AgentBriefCard
              key={brief.runId}
              brief={brief}
              nowMs={Date.parse(`${nowMinute}:00Z`)}
            />
          )}
        </AgentMainFeed>
      )}
      <div data-wb-agent-detail="" hidden={railOnly}>
        <WatchInPlaceContext value={director2On}>
          {director2On &&
            ["today", "sessions", "work", "team"].includes(agentView) &&
            directorCompaniesForAgents(agents).length > 1 && (
              <div role="group" aria-label="Company" data-wb-calm-company="">
                {directorCompaniesForAgents(agents).map((name) => (
                  <Button
                    key={name}
                    size="sm"
                    variant={name === company ? "secondary" : "ghost-muted"}
                    aria-pressed={name === company}
                    onClick={() => {
                      setCompany(name);
                      setTeamAgentId(null);
                      setWorkFilter(null);
                      useWorkbenchStore.getState().setAgentPeek(null);
                    }}
                  >
                    {name}
                  </Button>
                ))}
              </div>
            )}
          {(error || storageError) && (
            <p role="alert" data-wb-error="">
              {agentView === "today" || agentView === "sessions"
                ? "Could not save the workspace change. Try again."
                : error || storageError}
            </p>
          )}
          {elsewhere && !editing && (
            <DirectorElsewhereBanner
              directorLabel={elsewhere.label}
              currentLabel={elsewhere.currentLabel}
              onSwitch={() => {
                selectAgentEnvironment(elsewhere.id);
                setError(null);
              }}
            />
          )}
          {editing ? (
            <AgentSettingsForm
              editing={editing}
              isNew={!agents.some((a) => a.id === editing.id)}
              projects={projects.filter((p) => p.environmentId === workspace.environmentId)}
              providerEntries={providerEntries}
              onChange={setEditing}
              onSubmit={() => void saveEditing(editing)}
              onCancel={() => setEditing(null)}
            />
          ) : agentView === "switches" ? (
            <DirectorSwitches
              environmentId={workspace.environmentId}
              connected={workspace.connected}
              onRunSetup={() => showView("first-run")}
            />
          ) : agentView === "first-run" ? (
            !workspace.connected || !director2.supported ? (
              <section aria-label="Director Setup">
                <h2>Director Setup</h2>
                <p>
                  {!workspace.connected
                    ? "Connect to your agent workspace to set up the Director."
                    : "This server does not support Director Setup. Update the server to choose a Director. Existing conversations remain available."}
                </p>
              </section>
            ) : !board || boardQuery.error ? (
              <section aria-label="Director Setup">
                <h2>Director Setup</h2>
                {boardQuery.error ? (
                  <>
                    <p role="alert">Could not load the Director Setup. {boardQuery.error}</p>
                    <button type="button" onClick={boardQuery.refresh}>
                      Try Again
                    </button>
                  </>
                ) : (
                  <p role="status">Loading Director Setup…</p>
                )}
              </section>
            ) : (
              <FirstRun
                key={workspace.environmentId ?? "none"}
                agents={liveEntries}
                unusedAgents={unusedAgents}
                defaultDirectorId={board?.directorAgentId ?? legacyDirectorAgentId ?? null}
                suggestions={setup.suggestions}
                board={board}
                onArchiveUnused={() => archiveUnusedAgents({ confirm: false })}
                onTurnOn={setup.turnOn}
                onCancel={() => showView(director2On ? "today" : "tasks")}
              />
            )
          ) : agentView === "today" ? (
            <TodayView
              key={workspace.environmentId}
              environmentId={workspace.environmentId}
              board={board}
              boardLoading={boardQuery.isPending && workspace.connected}
              boardError={boardQuery.error}
              onRetryBoard={boardQuery.refresh}
              inbox={todayInbox}
              nowMs={Date.parse(nowMinute + ":00Z")}
              command={directorCommand}
              profiles={profilesById}
              team={companyTeam}
              director={mainAgent}
              setupNeeded={mainState.kind === "choose"}
              otherWorking={baseTasks?.working ?? []}
              ownThreadsWaiting={companyIds ? 0 : ownThreadsWaiting}
              onShowOwnThreads={() => {
                setSidebarThreadStatusFilter("needs-input");
                setMode("thread");
              }}
              onShowSessions={() => showView("sessions")}
              onShowWork={(agentId) => {
                // A status row always names its agent, or null for none: never keep an old filter.
                if (agentId !== undefined) setWorkFilter(agentId);
                showView("work");
              }}
              onVoiceAskDone={markVoiceAskDone}
              callDirector={
                <CallDirectorButton environmentId={workspace.environmentId} size="composer" />
              }
              onAddOutcome={addOutcome}
              decisionLoading={!workspace.ready}
              decisionUnavailable={!workspace.connected || !!workspace.error}
              focusPendingCompanyReset={focusHiddenByCompany}
              onAskDirector={askDirector}
              onFinishSetup={() => showView("first-run")}
              onOpen={openTask}
            />
          ) : agentView === "sessions" ? (
            <>
              <SessionsView
                onAnswerBoardItem={(id) => {
                  if (!board?.items.some((item) => item.id === id && item.state === "needs_owner"))
                    return false;
                  setSessionQuestionId(id);
                  return true;
                }}
                key={workspace.environmentId}
                environmentId={workspace.environmentId}
                profiles={profilesById}
                companyIds={companyIds}
                onOpen={openTask}
              />
              {sessionQuestion && workspace.environmentId && (
                <CalmDecision
                  kind="question"
                  item={sessionQuestion}
                  environmentId={workspace.environmentId}
                  profiles={profilesById}
                  agentNames={agentNames}
                  team={companyTeam}
                  command={directorCommand}
                  onSheetClose={() => setSessionQuestionId(null)}
                />
              )}
            </>
          ) : agentView === "work" ? (
            <WorkView
              environmentId={workspace.environmentId}
              board={board}
              boardLoading={boardQuery.isPending}
              boardError={boardQuery.error}
              onRetryBoard={boardQuery.refresh}
              command={directorCommand}
              profiles={profilesById}
              team={companyTeam}
              agentFilter={workFilterAgent?.id ?? null}
              onAgentFilter={setWorkFilter}
              onOpen={openTask}
              threads={shellById}
              tasks={
                <AgentTasksView
                  title="Other tasks"
                  environmentId={workspace.environmentId}
                  connected={workspace.connected}
                  error={workspace.error || tasksQuery.error || null}
                  unsupported={tasksUnsupported}
                  onRetry={() => {
                    void workspace.refresh();
                    tasksQuery.refresh();
                  }}
                  sections={workspace.ready ? baseTasks : null}
                  completedTotal={liveTasks?.completedTotal ?? 0}
                  onShowMoreCompleted={showMoreCompleted}
                  agents={workspace.entries}
                  scopeAgent={workFilterAgent}
                  allChannels={workFilterAgent === null}
                  onScopeChange={(all) => all && setWorkFilter(null)}
                  showScope={false}
                  foldWhenIdle
                  onOpen={openTask}
                />
              }
            />
          ) : agentView === "team" ? (
            <TeamView
              shownCompany={company === "All" ? null : company}
              environmentId={workspace.environmentId}
              profiles={profilesById}
              team={companyTeam}
              command={directorCommand}
              onOpen={openTask}
              agents={
                companyIds ? liveEntries.filter((a) => companyIds.has(a.profile.id)) : liveEntries
              }
              archived={workspace.entries.filter(
                (a) => a.archivedAt && (!companyIds || companyIds.has(a.profile.id)),
              )}
              unusedCount={companyIds ? 0 : unusedAgents.length}
              directorAgentId={mainAgent?.id ?? null}
              board={boardQuery.error ? null : board}
              threads={teamThreads}
              tasks={tasksQuery.error ? null : baseTasks}
              counts={countsByAgent}
              directorCallLive={directorCallLive}
              connected={workspace.connected}
              checkIns={teamReports.loaded && !teamReports.error ? teamReports.checkIns : null}
              openAgentId={
                teamAgentId !== null && selected?.id === teamAgentId ? teamAgentId : null
              }
              details={
                selected &&
                agentDetails(
                  selected,
                  <LaneSettings
                    key={selected.id}
                    agentId={selected.id}
                    agentLabel={agentName(selected.name)}
                    lane={board?.lanes.find((lane) => lane.agentId === selected.id)}
                    command={directorCommand}
                  />,
                )
              }
              busy={busy}
              onOpenAgent={(id) => {
                selectAgent(id);
                setTeamAgentId(id);
              }}
              onCloseAgent={() => setTeamAgentId(null)}
              onNewAgent={newAgent}
              onArchiveUnused={() => void archiveUnusedAgents()}
              onRestore={(agent) =>
                workspace
                  .save({ ...agent, archivedAt: null })
                  .then(() => undefined)
                  .catch((e) => setError(e.message))
              }
            />
          ) : agentView === "computers" ? (
            workspace.environmentId ? (
              <ComputersPanel
                key={workspace.environmentId}
                environmentId={workspace.environmentId}
                agents={agents.map((agent) => ({ id: agent.id, name: agent.name }))}
              />
            ) : (
              <p>Connect to your agent workspace to see the agents' computers.</p>
            )
          ) : agentView === "tasks" ? (
            <AgentTasksView
              environmentId={workspace.environmentId}
              connected={workspace.connected}
              error={workspace.error || tasksQuery.error || null}
              unsupported={tasksUnsupported}
              onRetry={() => {
                void workspace.refresh();
                tasksQuery.refresh();
              }}
              sections={workspace.ready ? baseTasks : null}
              completedTotal={liveTasks?.completedTotal ?? 0}
              onShowMoreCompleted={showMoreCompleted}
              agents={workspace.entries}
              scopeAgent={scopeAgent}
              allChannels={allChannels}
              onScopeChange={setAllChannels}
              onOpen={openTask}
            />
          ) : agentView === "make" ? (
            <AgentMakeView
              environmentId={workspace.environmentId}
              connected={workspace.connected}
              ready={workspace.ready}
              error={workspace.error || null}
              onRetry={() => void workspace.refresh()}
              pullRequests={madeItems}
              threads={taskThreads}
              owners={owners}
              directorAgentId={directorAgentId}
              agents={workspace.entries}
              scopeAgent={scopeAgent}
              allChannels={allChannels}
              onScopeChange={setAllChannels}
              onOpen={openTask}
              onOpenPost={(target) => {
                showView("campaigns");
                setCampaignFocus(target);
              }}
            />
          ) : agentView === "accounts" ? (
            workspace.environmentId ? (
              <>
                {director2On && (
                  <div data-wb-calm-mobile-accounts="">
                    <AccountMeters environmentId={workspace.environmentId} />
                  </div>
                )}
                <AgentAccountsPanel
                  key={workspace.environmentId}
                  environmentId={workspace.environmentId}
                  connected={workspace.connected}
                />
              </>
            ) : (
              <p>Connect to your agent workspace to see its accounts and keys.</p>
            )
          ) : agentView === "updates" ? (
            workspace.environmentId ? (
              <>
                {director2On && (triage.stopped.length > 0 || triage.older.length > 0) && (
                  <AgentQuestions
                    environmentId={workspace.environmentId}
                    triage={triage}
                    profiles={profilesById}
                    nowMs={Date.parse(nowMinute + ":00Z")}
                    onOpen={openTask}
                  />
                )}
                {brief && (
                  <AgentBriefCard
                    key={brief.runId}
                    brief={brief}
                    nowMs={Date.parse(nowMinute + ":00Z")}
                  />
                )}
                {director2On && board && (
                  <section>
                    <h2>Director Activity</h2>
                    <DirectorFeed
                      environmentId={workspace.environmentId}
                      liveEvents={board.recentEvents}
                      names={agentNames}
                    />
                  </section>
                )}
                <AgentUpdatesPanel
                  key={workspace.environmentId}
                  environmentId={workspace.environmentId}
                  connected={workspace.connected}
                />
              </>
            ) : (
              <p>Connect to your agent workspace to change how it keeps you updated.</p>
            )
          ) : agentView === "checkins" ? (
            <AgentCheckInInbox
              environmentId={workspace.environmentId}
              connected={workspace.connected}
              agents={workspace.entries}
              onOpen={(agent) => {
                selectAgent(agent.id);
                setEditing(null);
                setError(null);
                void start(agent);
              }}
            />
          ) : agentView === "campaigns" ? (
            <CampaignsView
              key={campaignFocus?.postId ?? "campaigns"}
              environmentId={workspace.environmentId}
              connected={workspace.connected}
              focus={campaignFocus}
            />
          ) : agentView === "schedules" ? (
            <SchedulesView
              environmentId={workspace.environmentId}
              connected={workspace.connected}
              agents={workspace.entries}
              onAgentChange={workspace.applyAgent}
              onOpenAgent={(agent) => {
                selectAgent(agent.profile.id);
                setEditing(null);
                setError(null);
                void start(agent.profile);
              }}
            />
          ) : agentView === "board" && selected ? (
            <AgentTeamBoard
              entries={boardEntries}
              ready={workspace.ready}
              busy={busy}
              environmentLabel={(id) =>
                environments.find((e) => e.environmentId === id)?.label ?? "another device"
              }
              onOpen={(agent) => {
                // Same as a tile: choose the agent, then open it the way the tile's effect would.
                selectAgent(agent.id);
                setEditing(null);
                setError(null);
                void start(agent);
              }}
            />
          ) : selected ? (
            agentDetails(selected)
          ) : (
            <div data-wb-agent-empty="">
              <span data-wb-eyebrow="">A Team That Remembers How You Work</span>
              <h2>Your Agents, Your Way</h2>
              <p>
                Give each agent a role, instructions, a workspace, and permissions. Keep their
                conversations together and return whenever you need them.
              </p>
              <button data-wb-primary="" onClick={newAgent}>
                <Plus size={17} />
                Create Your First Agent
              </button>
            </div>
          )}
        </WatchInPlaceContext>
      </div>
    </section>
  );
}
