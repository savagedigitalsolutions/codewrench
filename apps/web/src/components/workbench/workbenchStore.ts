import type { ScopedThreadRef } from "@t3tools/contracts";
import { directorCompany, type DirectorCompany } from "@t3tools/shared/director2Board";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { createMemoryStorage } from "../../lib/storage";
import { type CustomCodeTool, readCustomTools, type SavedCodeLayout } from "./codeLayouts";
import { type CodeTask, readTasks } from "./codeTasks";
import { readTeams, type SavedCodeTeam } from "./codeTeams";
import { readAgentView, readRememberedThread, type RememberedThread } from "./tabMemory";
import { renameGridPane, type GridLayout, type PaneLayout } from "./workspaceLayout";
import { readThreadTabs, threadTabKey, visitThreadTab, type SessionTab } from "./threadTabs";
import { isDetachedThreadWindow } from "./threadWindow";

export type WorkbenchMode = "agent" | "code" | "thread";
export type AgentPeek = "side" | "full" | null;
/** Director 2.0 views a conversation opens beside, so the board stays on screen. */
export const AGENT_PEEK_VIEWS: ReadonlySet<AgentView> = new Set([
  "today",
  "sessions",
  "work",
  "make",
]);
export const threadPaneKey = (thread: RememberedThread) =>
  JSON.stringify([thread.environmentId, thread.threadId]);

export function readThreadPanes(value: unknown): RememberedThread[] {
  if (!Array.isArray(value)) return [];
  const panes: RememberedThread[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const thread = readRememberedThread(item);
    if (!thread || !thread.environmentId || seen.has(threadPaneKey(thread))) continue;
    seen.add(threadPaneKey(thread));
    panes.push(thread);
  }
  return panes;
}
const codePaneKinds = ["claude", "codex", "shell", "custom"] as const;
export interface CodePane {
  /** Also the terminal id, so a pane reattaches to its running session after a reload. */
  id: string;
  kind: (typeof codePaneKinds)[number];
  label: string;
  /** The model the CLI was started with. The CLI can change it later without this knowing. */
  model?: { slug: string; name: string };
  /** The line a custom CLI pane types into its shell. */
  command?: string;
  /** The pane's own git worktree, when it does not work in the shared project folder. */
  worktree?: { path: string; branch: string };
}
/** One project's Code tab: its open terminals and how they are arranged. */
export interface CodeWorkspaceState {
  panes: CodePane[];
  layout?: Partial<GridLayout>;
  browserOpen?: boolean;
  browserUrl?: string;
  savedLayouts?: SavedCodeLayout[];
  savedTeams?: SavedCodeTeam[];
  tasks?: ReadonlyArray<CodeTask>;
  tasksOpen?: boolean;
  /** Free-form notes kept with the workspace. */
  notes?: string;
  notesOpen?: boolean;
}
function readCodeWorkspaces(value: unknown): Record<string, CodeWorkspaceState> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) => {
      const panes = (entry as Partial<CodeWorkspaceState> | null)?.panes;
      if (!Array.isArray(panes)) return [];
      const valid = panes
        .filter(
          (pane): pane is CodePane =>
            typeof pane?.id === "string" &&
            typeof pane.label === "string" &&
            codePaneKinds.includes(pane.kind),
        )
        .map(({ id, kind, label, model, command, worktree }): CodePane => ({
          id,
          kind,
          label,
          ...(typeof worktree?.path === "string" && typeof worktree.branch === "string"
            ? { worktree: { path: worktree.path, branch: worktree.branch } }
            : {}),
          ...(typeof command === "string" ? { command } : {}),
          ...(typeof model?.slug === "string" && typeof model.name === "string"
            ? { model: { slug: model.slug, name: model.name } }
            : {}),
        }));
      const {
        layout,
        browserOpen,
        browserUrl,
        savedLayouts,
        savedTeams,
        notes,
        notesOpen,
        tasks,
        tasksOpen,
      } = entry as CodeWorkspaceState;
      return [
        [
          key,
          {
            panes: valid,
            ...(layout && typeof layout === "object" ? { layout } : {}),
            browserOpen: browserOpen === true,
            ...(typeof browserUrl === "string" ? { browserUrl } : {}),
            ...(typeof notes === "string" ? { notes: notes.slice(0, 20_000) } : {}),
            notesOpen: notesOpen === true,
            savedTeams: readTeams(savedTeams),
            tasks: readTasks(tasks),
            tasksOpen: tasksOpen === true,
            // Shape is checked again when a layout is opened; a bad entry opens nothing.
            ...(Array.isArray(savedLayouts)
              ? {
                  savedLayouts: savedLayouts.filter(
                    (item) =>
                      typeof item?.name === "string" &&
                      Array.isArray(item.panes) &&
                      Array.isArray(item.layout?.rows),
                  ),
                }
              : {}),
          },
        ],
      ];
    }),
  );
}
/**
 * The Agents tab shows Chat (`conversation`), Tasks or Make for Main or a channel; the views under
 * Manage (schedules, campaigns, Director settings, the team board, the check-in inbox); one
 * agent's details; or the Main agent picker. With Director 2.0 on it shows Today, Work, Team and
 * Computers instead, and `first-run` sets the new Director up.
 */
export type AgentView =
  | "conversation"
  | "tasks"
  | "make"
  | "choose-main"
  | "board"
  | "checkins"
  | "campaigns"
  | "schedules"
  | "director"
  | "accounts"
  | "computers"
  | "updates"
  | "details"
  | "sessions"
  | "today"
  | "work"
  | "team"
  | "first-run"
  | "switches";

interface WorkbenchState {
  codeWorkspaces: Record<string, CodeWorkspaceState>;
  selectedCodeWorkspace: string | null;
  saveCodeWorkspace: (key: string, workspace: CodeWorkspaceState) => void;
  /** Custom CLI launchers, per environment. */
  customCodeTools: Record<string, CustomCodeTool[]>;
  saveCustomCodeTools: (environmentId: string, tools: CustomCodeTool[]) => void;
  selectCodeWorkspace: (key: string) => void;
  /** The Code tab should open its Launch Team form as soon as it can. */
  codeTeamRequested: boolean;
  /** Asks for that form, in `workspace` when given. */
  requestCodeTeam: (workspace: string | null) => void;
  clearCodeTeamRequest: () => void;
  mode: WorkbenchMode;
  agentView: AgentView;
  /** Persisted, so the Agents tab reopens on the view it was left on. */
  setAgentView: (view: AgentView) => void;
  /**
   * A conversation opened over Today or Work without leaving them: beside the board, or at full
   * size with the board kept underneath. Never persisted; a reload lands back on the board.
   */
  company: DirectorCompany;
  setCompany: (company: DirectorCompany) => void;
  watchedItem: ScopedThreadRef | null;
  watchItem: (ref: ScopedThreadRef) => void;
  agentPeek: AgentPeek;
  setAgentPeek: (peek: AgentPeek, resizing?: boolean) => void;
  /** The agent computer the Computers view opens on, set by "Open Computers" in the browser panel. */
  focusedComputerAgentId: string | null;
  openComputer: (agentId: string) => void;
  clearFocusedComputer: () => void;
  /** The Today decision sheet to open when clicking a Director/approval notification. */
  focusedDecisionKey: string | null;
  focusedDecisionNonce: number;
  openDirectorDecision: (key: string) => void;
  clearFocusedDecision: () => void;
  /** The ordinary thread the Threads tab was last showing. */
  lastThread: RememberedThread | null;
  rememberThread: (thread: RememberedThread) => void;
  threadTabs: SessionTab[];
  activeThreadTab: string | null;
  primaryThreadTab: string | null;
  syncThreadWorkspace: (thread: SessionTab) => void;
  focusThreadPane: (thread: RememberedThread) => boolean;
  selectThreadPane: (thread: RememberedThread) => void;
  /**
   * Shows `thread` in the selected split pane, in that pane's place. False when the selected
   * pane is the primary session, which follows the route instead.
   */
  replaceSelectedThreadPane: (thread: RememberedThread) => boolean;
  threadPaneFocusRequest: { key: string } | null;
  visitThreadTab: (thread: SessionTab) => void;
  closeThreadTab: (key: string) => void;
  threadPanes: RememberedThread[];
  threadGridLayout: Partial<GridLayout> | null;
  saveThreadGridLayout: (layout: GridLayout) => void;
  setThreadPanes: (panes: RememberedThread[]) => void;
  layouts: Record<string, PaneLayout>;
  setMode: (mode: WorkbenchMode) => void;
  saveLayout: (key: string, layout: PaneLayout) => void;
}
const fallback = createMemoryStorage();
// A detached session starts alone and cannot overwrite the main window's layout/mode.
const detachedWindow = isDetachedThreadWindow();
const storage = {
  getItem: (key: string) => {
    try {
      return (detachedWindow ? sessionStorage : localStorage).getItem(key);
    } catch {
      return fallback.getItem(key);
    }
  },
  setItem: (key: string, value: string) => {
    try {
      (detachedWindow ? sessionStorage : localStorage).setItem(key, value);
    } catch {
      fallback.setItem(key, value);
    }
  },
  removeItem: (key: string) => {
    try {
      (detachedWindow ? sessionStorage : localStorage).removeItem(key);
    } catch {
      fallback.removeItem(key);
    }
  },
};

/** How a Code workspace is kept: one per project on each computer. */
export const codeWorkspaceKey = (environmentId: string | null, projectId: string) =>
  `${environmentId}:${projectId}`;

export const useWorkbenchStore = create<WorkbenchState>()(
  persist(
    (set, get) => ({
      mode: "thread",
      agentView: "conversation",
      setAgentView: (agentView) => set({ agentView, watchedItem: null, agentPeek: null }),
      company: "All",
      setCompany: (company) => set({ company }),
      watchedItem: null,
      watchItem: (watchedItem) => set({ watchedItem, agentPeek: "side" }),
      agentPeek: null,
      setAgentPeek: (agentPeek, resizing = false) =>
        set({ agentPeek, ...(resizing ? {} : { watchedItem: null }) }),
      focusedComputerAgentId: null,
      openComputer: (agentId) =>
        set({ mode: "agent", agentView: "computers", focusedComputerAgentId: agentId }),
      clearFocusedComputer: () => set({ focusedComputerAgentId: null }),
      focusedDecisionKey: null,
      focusedDecisionNonce: 0,
      openDirectorDecision: (key) =>
        set((state) => ({
          mode: "agent",
          agentView: "today",
          watchedItem: null,
          agentPeek: null,
          focusedDecisionKey: key,
          focusedDecisionNonce: state.focusedDecisionNonce + 1,
        })),
      clearFocusedDecision: () => set({ focusedDecisionKey: null }),
      lastThread: null,
      threadTabs: [],
      activeThreadTab: null,
      primaryThreadTab: null,
      threadPaneFocusRequest: null,
      syncThreadWorkspace: (thread) =>
        set((state) => {
          const key = threadTabKey(thread);
          const wasSplit = state.threadPanes.some((pane) => threadPaneKey(pane) === key);
          const previous = state.threadTabs.find(
            (tab) => threadTabKey(tab) === state.primaryThreadTab,
          );
          const threadPanes = readThreadPanes([
            ...state.threadPanes.filter((pane) => threadPaneKey(pane) !== key),
            ...(wasSplit && previous && !previous.draftId && threadTabKey(previous) !== key
              ? [previous]
              : []),
          ]);
          return {
            // Only the primary session and its panes stay open; the sidebar lists the rest.
            threadTabs: readThreadTabs([thread, ...threadPanes]),
            threadPanes,
            primaryThreadTab: key,
            activeThreadTab:
              state.primaryThreadTab === key &&
              state.activeThreadTab &&
              (state.activeThreadTab === key ||
                threadPanes.some((pane) => threadPaneKey(pane) === state.activeThreadTab))
                ? state.activeThreadTab
                : key,
          };
        }),
      focusThreadPane: (thread) => {
        const state = get();
        const key = threadPaneKey(thread);
        if (
          key !== state.primaryThreadTab &&
          !state.threadPanes.some((pane) => threadPaneKey(pane) === key)
        )
          return false;
        set({ activeThreadTab: key, threadPaneFocusRequest: { key } });
        return true;
      },
      selectThreadPane: (thread) =>
        set({ activeThreadTab: threadPaneKey(thread), threadPaneFocusRequest: null }),
      replaceSelectedThreadPane: (thread) => {
        const state = get();
        const selected = state.activeThreadTab;
        const key = threadPaneKey(thread);
        const index = state.threadPanes.findIndex((pane) => threadPaneKey(pane) === selected);
        if (!selected || index === -1 || selected === state.primaryThreadTab) return false;
        if (key === state.primaryThreadTab) return false;
        const threadPanes = readThreadPanes(state.threadPanes.with(index, thread));
        set({
          threadPanes,
          threadTabs: readThreadTabs(
            state.threadTabs.map((tab) => (threadTabKey(tab) === selected ? thread : tab)),
          ),
          threadGridLayout: state.threadGridLayout
            ? renameGridPane(state.threadGridLayout, selected, key)
            : null,
          activeThreadTab: key,
          threadPaneFocusRequest: { key },
        });
        return true;
      },
      visitThreadTab: (thread) =>
        set((state) => ({
          threadTabs: visitThreadTab(state.threadTabs, thread),
          activeThreadTab: threadTabKey(thread),
        })),
      closeThreadTab: (key) =>
        set((state) => ({
          threadTabs: state.threadTabs.filter((tab) => threadTabKey(tab) !== key),
          threadPanes: state.threadPanes.filter((pane) => threadPaneKey(pane) !== key),
          primaryThreadTab: state.primaryThreadTab === key ? null : state.primaryThreadTab,
          activeThreadTab:
            state.activeThreadTab === key
              ? state.primaryThreadTab !== key
                ? state.primaryThreadTab
                : null
              : state.activeThreadTab,
          threadPaneFocusRequest:
            state.activeThreadTab === key &&
            state.primaryThreadTab &&
            state.primaryThreadTab !== key
              ? { key: state.primaryThreadTab }
              : state.threadPaneFocusRequest,
        })),
      threadPanes: [],
      threadGridLayout: null,
      saveThreadGridLayout: (threadGridLayout) => set({ threadGridLayout }),
      setThreadPanes: (panes) =>
        set((state) => {
          const threadPanes = readThreadPanes(
            panes.filter((pane) => threadPaneKey(pane) !== state.primaryThreadTab),
          );
          const keys = new Set(threadPanes.map(threadPaneKey));
          const removed = new Set(
            state.threadPanes.filter((pane) => !keys.has(threadPaneKey(pane))).map(threadPaneKey),
          );
          const added = threadPanes.filter(
            (pane) => !state.threadPanes.some((old) => threadPaneKey(old) === threadPaneKey(pane)),
          );
          const focusKey = added.length
            ? threadPaneKey(added[added.length - 1]!)
            : state.activeThreadTab && removed.has(state.activeThreadTab)
              ? state.primaryThreadTab
              : null;
          return {
            threadPanes,
            threadTabs: readThreadTabs([
              ...state.threadTabs.filter((tab) => !removed.has(threadTabKey(tab))),
              ...threadPanes,
            ]),
            ...(focusKey
              ? { activeThreadTab: focusKey, threadPaneFocusRequest: { key: focusKey } }
              : {}),
          };
        }),
      rememberThread: (thread) =>
        set((state) =>
          state.lastThread?.environmentId === thread.environmentId &&
          state.lastThread.threadId === thread.threadId
            ? state
            : { lastThread: thread },
        ),
      layouts: {},
      codeWorkspaces: {},
      selectedCodeWorkspace: null,
      saveCodeWorkspace: (key, workspace) =>
        set((state) => ({ codeWorkspaces: { ...state.codeWorkspaces, [key]: workspace } })),
      selectCodeWorkspace: (selectedCodeWorkspace) => set({ selectedCodeWorkspace }),
      customCodeTools: {},
      saveCustomCodeTools: (environmentId, tools) =>
        set((state) => ({ customCodeTools: { ...state.customCodeTools, [environmentId]: tools } })),
      codeTeamRequested: false,
      requestCodeTeam: (workspace) =>
        set({
          codeTeamRequested: true,
          ...(workspace === null ? {} : { selectedCodeWorkspace: workspace }),
        }),
      clearCodeTeamRequest: () => set({ codeTeamRequested: false }),
      setMode: (mode) =>
        set({ mode, watchedItem: null, agentPeek: null, codeTeamRequested: false }),
      saveLayout: (key, layout) =>
        set((state) => ({ layouts: { ...state.layouts, [key]: layout } })),
    }),
    {
      name: detachedWindow ? "workbench:detached:v1" : "workbench:presentation:v1",
      storage: createJSONStorage(() => storage),
      merge: (persisted, current) => {
        if (!persisted || typeof persisted !== "object") return current;
        const value = persisted as Partial<WorkbenchState>;
        const remembered = readRememberedThread(value.lastThread);
        const savedTabs = readThreadTabs(value.threadTabs);
        const primary =
          typeof value.primaryThreadTab === "string" &&
          savedTabs.some((tab) => threadTabKey(tab) === value.primaryThreadTab)
            ? value.primaryThreadTab
            : remembered
              ? threadTabKey(remembered)
              : null;
        const panes = readThreadPanes(value.threadPanes).filter(
          (pane) => threadPaneKey(pane) !== primary,
        );
        const tabs = readThreadTabs([
          ...savedTabs,
          ...(remembered && primary === threadTabKey(remembered) ? [remembered] : []),
          ...panes,
        ]);
        const active =
          typeof value.activeThreadTab === "string" &&
          tabs.some((tab) => threadTabKey(tab) === value.activeThreadTab)
            ? value.activeThreadTab
            : primary;
        return {
          ...current,
          mode: value.mode === "agent" || value.mode === "code" ? value.mode : "thread",
          company: directorCompany(value.company),
          agentView: readAgentView(value.agentView),
          lastThread: readRememberedThread(value.lastThread),
          threadTabs: tabs,
          primaryThreadTab: primary,
          activeThreadTab: active,
          threadPanes: panes,
          threadGridLayout:
            value.threadGridLayout &&
            typeof value.threadGridLayout === "object" &&
            !Array.isArray(value.threadGridLayout)
              ? value.threadGridLayout
              : null,
          threadPaneFocusRequest: active ? { key: active } : null,
          layouts:
            value.layouts && typeof value.layouts === "object" && !Array.isArray(value.layouts)
              ? value.layouts
              : {},
          codeWorkspaces: readCodeWorkspaces(value.codeWorkspaces),
          customCodeTools:
            value.customCodeTools && typeof value.customCodeTools === "object"
              ? Object.fromEntries(
                  Object.entries(value.customCodeTools).map(([key, tools]) => [
                    key,
                    readCustomTools(tools),
                  ]),
                )
              : {},
          selectedCodeWorkspace:
            typeof value.selectedCodeWorkspace === "string" ? value.selectedCodeWorkspace : null,
        };
      },
      partialize: (state) => ({
        mode: state.mode,
        agentView: state.agentView,
        company: state.company,
        lastThread: state.lastThread,
        threadTabs: state.threadTabs,
        activeThreadTab: state.activeThreadTab,
        primaryThreadTab: state.primaryThreadTab,
        threadPanes: state.threadPanes,
        threadGridLayout: state.threadGridLayout,
        layouts: state.layouts,
        codeWorkspaces: state.codeWorkspaces,
        customCodeTools: state.customCodeTools,
        selectedCodeWorkspace: state.selectedCodeWorkspace,
      }),
    },
  ),
);
