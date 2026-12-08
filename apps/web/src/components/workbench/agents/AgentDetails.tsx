import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { ArrowRight, MessageSquare, Phone, Pin, Plus, Settings2, Trash2 } from "lucide-react";
import type { ReactNode } from "react";

import type { useThreadShells } from "../../../state/entities";
import type { ProviderInstanceEntry } from "../../../providerInstances";
import { formatRelativeTimeLabel } from "../../../timestampFormat";
import { openVoiceConversation } from "../../../voice/voiceActions";
import { AgentAvatar } from "../AgentAvatar";
import { AgentGoalsPanel } from "../AgentGoalsPanel";
import { AgentMovePanel } from "../AgentMovePanel";
import { AgentRecoveryPanel } from "../AgentRecoveryPanel";
import { AgentSecretsPanel } from "../AgentSecretsPanel";
import { AgentSyncPanel } from "../AgentSyncPanel";
import { GrokBotHistory } from "../GrokBotMigration";
import { agentName } from "../agentTasks.logic";
import type { useAgentWorkspace } from "../useAgentWorkspace";
import { sessionKey, summarizePurpose, type AgentProfile } from "../workbenchPreferences";

type ThreadShell = ReturnType<typeof useThreadShells>[number];

/**
 * One agent's page: who it is, its conversation and voice, current activity, recovery, goals,
 * keys, task conversations, history, instructions, moving and archiving. `children` sits under
 * the header for settings only one layout has (Director 2.0 puts the agent's work limits there).
 */
export function AgentDetails({
  workspace,
  environmentId,
  selected,
  selectedRecord,
  busy,
  conversations,
  primaryConversation,
  oldCopyCount,
  providerEntries,
  syncOn,
  saveAgent,
  onEdit,
  onStart,
  onReturnToWorkspace,
  onOpenConversation,
  onArchiveOldCopies,
  onArchive,
  onReviewCheckIns,
  onMoved,
  children,
  plain,
}: {
  workspace: ReturnType<typeof useAgentWorkspace>;
  environmentId: EnvironmentId | null;
  selected: AgentProfile;
  selectedRecord: ReturnType<typeof useAgentWorkspace>["entries"][number] | undefined;
  busy: boolean;
  conversations: ReadonlyArray<ThreadShell>;
  primaryConversation: ThreadShell | undefined;
  oldCopyCount: number;
  providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  /** Agent sync is on, so moving by hand is not offered. */
  syncOn: boolean;
  saveAgent: (agent: AgentProfile) => void;
  onEdit: () => void;
  onStart: (separate: boolean) => void;
  onReturnToWorkspace: () => void;
  onOpenConversation: (thread: ThreadShell) => void;
  onArchiveOldCopies: () => void;
  onArchive: () => void;
  onReviewCheckIns: () => void;
  onMoved: () => void;
  children?: ReactNode;
  /**
   * Set in the Director 2.0 layout: `role` replaces the profile text (the Director's job), and
   * `voice` says whether the Call button shows.
   */
  plain?: { readonly role: string | null; readonly voice: boolean } | undefined;
}) {
  // The Director 2.0 layout keeps its words plain and its internals under Advanced; the old
  // layout is left as it was.
  const say = (old: string, plainWords: string) => (plain ? plainWords : old);
  const recovery = selectedRecord && (
    <AgentRecoveryPanel
      key={`recovery:${selectedRecord.profile.id}`}
      agent={selectedRecord}
      save={workspace.save}
      prepare={workspace.prepare}
      providers={providerEntries}
    />
  );
  const history = (
    <GrokBotHistory
      key={`archive:${selected.id}`}
      agentId={selected.id}
      serverArchive={selectedRecord?.archive ?? undefined}
      initiallyExpanded={!plain}
    />
  );
  const moving = (
    <>
      <AgentSyncPanel />
      {environmentId && !syncOn && (
        <AgentMovePanel
          key={`move:${environmentId}`}
          sourceEnvironmentId={environmentId}
          selectedAgentId={selected.id}
          onMoved={onMoved}
        />
      )}
    </>
  );
  const showCall =
    Boolean(selectedRecord?.primaryThreadId && workspace.environmentId) && (!plain || plain.voice);
  const status = primaryConversation
    ? primaryConversation.hasPendingApprovals
      ? say("Waiting For Approval", "Waiting for your approval")
      : primaryConversation.hasPendingUserInput
        ? say("Waiting For Your Reply", "Waiting for your reply")
        : primaryConversation.source.status.replaceAll("_", " ")
    : null;
  return (
    <>
      <header data-wb-agent-title="">
        <AgentAvatar agent={selected} size={64} />
        <div>
          <h2>{agentName(selected.name)}</h2>
          <p>{plain?.role ?? selected.description}</p>
        </div>
        <button aria-label={say("Agent Settings", "Agent settings")} onClick={onEdit}>
          <Settings2 size={18} />
        </button>
        <button
          aria-label={
            selected.pinned ? say("Unpin Agent", "Unpin agent") : say("Pin Agent", "Pin agent")
          }
          aria-pressed={selected.pinned}
          onClick={() => saveAgent({ ...selected, pinned: !selected.pinned })}
        >
          <Pin size={17} />
        </button>
      </header>
      <div data-wb-actions="">
        <button data-wb-primary="" disabled={busy} onClick={() => onStart(false)}>
          <Plus size={16} />
          {busy
            ? "Opening…"
            : selectedRecord?.primaryThreadId
              ? say("Continue Conversation", "Continue conversation")
              : say("Open Conversation", "Open conversation")}
        </button>
        {showCall && (
          <button
            onClick={() =>
              openVoiceConversation({
                environmentId: workspace.environmentId!,
                threadId: ThreadId.make(selectedRecord!.primaryThreadId!),
                name: selected.name,
              })
            }
          >
            <Phone size={16} />
            {say("Talk To Agent", "Call")}
          </button>
        )}
        {!plain && (
          <button onClick={onReturnToWorkspace}>
            <ArrowRight size={16} />
            Return To Workspace
          </button>
        )}
      </div>
      {children}
      {primaryConversation && (
        <section aria-label={say("Current Workbench Activity", "What it is doing now")}>
          <h3>{say("Current Workbench Activity", "What it is doing now")}</h3>
          <p>{status}</p>
          <p>Last activity {formatRelativeTimeLabel(primaryConversation.updatedAt)}</p>
          {primaryConversation.source.lastError && (
            <p role="alert">{primaryConversation.source.lastError}</p>
          )}
        </section>
      )}
      {!plain && recovery}
      {selectedRecord && workspace.environmentId && (
        <AgentGoalsPanel
          key={`goals:${workspace.environmentId}:${selectedRecord.profile.id}`}
          environmentId={workspace.environmentId}
          agent={selectedRecord}
          connected={workspace.connected}
          onAgentChange={workspace.applyAgent}
          onReviewCheckIns={onReviewCheckIns}
        />
      )}
      {selectedRecord && workspace.environmentId && (
        <AgentSecretsPanel
          key={`secrets:${workspace.environmentId}:${selectedRecord.profile.id}`}
          environmentId={workspace.environmentId}
          agent={selectedRecord}
          connected={workspace.connected}
        />
      )}
      <h3>{say("Task Conversations", "Other conversations")}</h3>
      <button disabled={busy} onClick={() => onStart(true)}>
        {say("New Task Conversation", "New conversation")}
      </button>
      {conversations.length ? (
        conversations.map((t) => (
          <button
            data-wb-conversation=""
            key={sessionKey(t.environmentId, t.id)}
            onClick={() => onOpenConversation(t)}
          >
            <MessageSquare size={18} />
            <span>
              <strong>{t.title}</strong>
              <small>
                {summarizePurpose(
                  t.source.latestVisibleMessage?.text ||
                    say("Open Conversation", "Open conversation"),
                  160,
                )}
              </small>
            </span>
            <ArrowRight size={16} />
          </button>
        ))
      ) : (
        <p>
          {say(
            "Your ongoing conversation starts here. Imported messages are shown below; opening a conversation does not start a task.",
            "No other conversations yet. Opening one does not start any work.",
          )}
        </p>
      )}
      {oldCopyCount > 0 && (
        <button disabled={busy} onClick={onArchiveOldCopies}>
          {say("Archive Old Copies", "Archive old copies")} ({oldCopyCount})
        </button>
      )}
      {!plain && history}
      <details data-wb-agent-instructions="">
        <summary>{say("Saved Instructions", "Instructions")}</summary>
        <p>{selected.instructions || say("No custom instructions yet.", "No instructions yet.")}</p>
      </details>
      {plain ? (
        <details data-wb-agent-advanced="">
          <summary>Advanced</summary>
          {recovery}
          {history}
          {moving}
        </details>
      ) : (
        moving
      )}
      <button data-wb-remove="" onClick={onArchive}>
        <Trash2 size={14} />
        {say("Archive Agent", "Archive agent")}
      </button>
    </>
  );
}
