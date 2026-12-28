/* oxlint-disable shadcn/no-unknown-classes -- Shared feature classes are defined by the calm Today styles. */
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { otherDecisionNotNowKey, type DecisionUrgencyReason } from "@t3tools/shared/calmInbox";
import { Ellipsis } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useNowMinute } from "../../../hooks/useNowMinute";
import { useThreadShell } from "../../../state/entities";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../ui/menu";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../../ui/sheet";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { inboxPut, inboxRemove } from "../inboxStateStore";
import { AgentApprovalCards } from "../AgentApprovalCards";
import { ThreadContextSnippet } from "../ThreadContextSnippet";
import { AgentAvatar } from "../AgentAvatar";
import { AgentTaskCard, type OpenTarget } from "../AgentTaskCard";
import { useAgentTaskActions } from "../agentTaskActions";
import { notNowKey } from "../agentTasks.logic";
import type { AgentProfile } from "../workbenchPreferences";
import { calmText, titleCaseLabel, type OtherDecisionSource } from "./calmInbox.logic";
import { decisionCopy } from "./decisionCopy";
import { WaitingPullRequestCard } from "./WaitingPullRequestCard";
import { WaitingExternalQuestionCard } from "./WaitingExternalQuestionCard";
import { DecisionAge } from "./DecisionAge";
import "./calm-decision.css";

export type { OtherDecisionSource } from "./calmInbox.logic";

export interface OtherDecisionProps {
  readonly source: OtherDecisionSource;
  readonly onSheetClose?: () => void;
  readonly environmentId: EnvironmentId;
  readonly profiles: ReadonlyMap<string, AgentProfile>;
  readonly onOpen: (target: OpenTarget, agentId: string | null) => void;
  readonly onVoiceAskDone: (sequence: number) => void;
  /** The Decide list's age chip: when it started waiting and whether it is stale. */
  readonly waiting?: { readonly at: string; readonly nowMs: number; readonly stale: boolean };
  /** Incremented when a notification clicks through to this decision; opens its details sheet. */
  readonly focusNonce?: number;
  readonly onFocusConsumed?: () => void;
  /** Urgency badge metadata from calmInbox. */
  readonly urgency?: {
    readonly reason: DecisionUrgencyReason | null;
    readonly label: string | null;
  };
  /** Highlighted by Today keyboard triage (j/k). */
  readonly selected?: boolean;
  readonly onSelect?: () => void;
  readonly onActionComplete?: () => void;
  readonly keyboardAction?: {
    readonly nonce: number;
    readonly kind: "open" | "preview" | "snooze" | "choice";
    readonly choiceIndex?: number;
  } | null;
}

/** Existing Today decisions, with one compact entry and the original controls in context. */
export function OtherDecision(props: OtherDecisionProps) {
  // A refreshed source must not inherit another decision's drafts or handled state.
  const { source } = props;
  const key =
    source.kind === "approval"
      ? source.approval.id
      : source.kind === "task"
        ? notNowKey(source.task)
        : source.kind === "voice"
          ? source.ask.sequence
          : source.kind === "externalInbox"
            ? source.question.id
            : source.pr.url;
  return <Decision key={`${props.environmentId}:${source.kind}:${key}`} {...props} />;
}

function Decision({
  source,
  environmentId,
  profiles,
  onOpen,
  onVoiceAskDone,
  onSheetClose,
  waiting,
  focusNonce,
  onFocusConsumed,
  urgency,
  selected,
  onSelect,
  onActionComplete,
  keyboardAction,
}: OtherDecisionProps) {
  const minute = useNowMinute();
  const [open, setVisible] = useState(!!onSheetClose);
  const [visited, setVisited] = useState(!!onSheetClose);
  const setOpen = (value: boolean) => {
    setVisible(value);
    if (!value) onSheetClose?.();
  };
  const [voiceDone, setVoiceDone] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const handled = useAgentTaskActions((state) =>
    source.kind === "task"
      ? state.handled.find(
          (entry) =>
            entry.environmentId === environmentId &&
            notNowKey(entry.item) === notNowKey(source.task),
        )
      : undefined,
  );
  const agentId =
    source.kind === "approval"
      ? source.approval.agentId
      : source.kind === "task"
        ? source.task.agentId
        : null;
  const owner = agentId ? profiles.get(agentId) : undefined;
  const fallbackName =
    source.kind === "voice"
      ? "Director"
      : source.kind === "pr"
        ? "Platform Engineering"
        : source.kind === "externalInbox"
          ? "Team Inbox"
          : source.kind === "approval"
            ? calmText(source.approval.agentLabel, "Agent")
            : calmText(source.task.ownerLabel, "Agent");
  const fallbackDepartment =
    source.kind === "voice"
      ? "Director"
      : source.kind === "pr"
        ? "Platform Engineering"
        : source.kind === "externalInbox"
          ? "Acme Studios Sales"
          : source.kind === "approval" && source.approval._tag === "spend"
            ? "Finance and Admin"
            : null;
  const avatar = owner
    ? { ...owner, name: calmText(owner.name, fallbackName) }
    : {
        name: fallbackName,
        color: "var(--color-muted-foreground)",
        ...(fallbackDepartment
          ? { org: { company: "CodeWrench", department: fallbackDepartment, reportsTo: null } }
          : {}),
      };
  const taskThread = useThreadShell(
    source.kind === "task" && source.task.threadId
      ? scopeThreadRef(environmentId, ThreadId.make(source.task.threadId))
      : null,
  );
  const copy = decisionCopy(source);
  const title = titleCaseLabel(copy.title);
  const taskThreadTitle =
    source.kind === "task" &&
    taskThread?.title &&
    taskThread.title.trim().toLowerCase() !== copy.title.trim().toLowerCase()
      ? taskThread.title
      : null;
  const taskAssistantPreview =
    source.kind === "task"
      ? taskThread?.source.latestVisibleMessage?.role === "assistant"
        ? taskThread.source.latestVisibleMessage.text
        : source.task.detail
      : null;
  const result = handled?.result ?? (voiceDone ? "Done" : null);
  const sheetTitle = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const lastKeyboardNonce = useRef<number>(0);
  const showDetails = () => {
    onSelect?.();
    setVisited(true);
    setOpen(true);
  };
  const snooze = () => {
    const key = otherDecisionNotNowKey(source);
    inboxPut(environmentId, "notNow", key);
    setOpen(false);
    onActionComplete?.();
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "success",
        title: "Put aside for three days",
        actionProps: {
          children: "Undo",
          onClick: () => {
            inboxRemove(environmentId, "notNow", key);
            toastManager.close(toastId);
          },
        },
      }),
    );
  };
  useEffect(() => {
    if (!focusNonce) return;
    setVisited(true);
    setOpen(true);
    trigger.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    onFocusConsumed?.();
  }, [focusNonce]);
  useEffect(() => {
    if (selected) trigger.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const finishVoice = () => {
    if (source.kind !== "voice" || voiceDone) return;
    onVoiceAskDone(source.ask.sequence);
    setVoiceDone(true);
    setOpen(false);
    onActionComplete?.();
  };
  useEffect(() => {
    if (!keyboardAction || keyboardAction.nonce === lastKeyboardNonce.current) return;
    lastKeyboardNonce.current = keyboardAction.nonce;
    if (keyboardAction.kind === "preview") {
      returnFocus.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setVisited(true);
      setOpen(true);
      return;
    }
    if (keyboardAction.kind === "open") {
      showDetails();
      return;
    }
    if (keyboardAction.kind === "snooze") {
      snooze();
      return;
    }
    if (keyboardAction.kind === "choice" && keyboardAction.choiceIndex === 0) {
      if (source.kind === "voice") finishVoice();
      else showDetails();
    }
  }, [keyboardAction]);
  const openThread: OtherDecisionProps["onOpen"] = (target, id) => {
    setOpen(false);
    onOpen(target, id);
  };
  const row = (
    <>
      <button
        type="button"
        ref={trigger}
        className="calm-decision-trigger"
        aria-haspopup="dialog"
        onClick={showDetails}
      >
        <AgentAvatar agent={avatar} state="needsYou" size={40} />
        <span className="calm-copy">
          <span className="calm-title-line">
            <strong>{title}</strong>
            {urgency?.label && (
              <span className="calm-urgency-badge" data-urgency={urgency.reason ?? "urgent"}>
                {urgency.label}
              </span>
            )}
          </span>
          <small>{result ?? copy.ask}</small>
          {source.kind === "approval" && (
            <ThreadContextSnippet
              threadTitle={source.approval.threadTitle}
              latestAssistantPreview={source.approval.latestAssistantPreview}
              calm
              compact
              dedupeAgainst={result ?? copy.ask}
            />
          )}
          {source.kind === "task" && (
            <ThreadContextSnippet
              threadTitle={taskThreadTitle}
              latestAssistantPreview={taskAssistantPreview}
              calm
              compact
              dedupeAgainst={result ?? copy.ask}
            />
          )}
        </span>
      </button>
      {waiting && <DecisionAge {...waiting} />}
      <div className="calm-actions">
        <Button
          size="sm"
          aria-haspopup={source.kind === "voice" ? undefined : "dialog"}
          disabled={voiceDone}
          onClick={source.kind === "voice" ? finishVoice : showDetails}
        >
          {result ?? copy.action}
        </Button>
      </div>
      <Menu>
        <MenuTrigger
          render={<Button variant="ghost-muted" size="icon-sm" />}
          aria-label="More Actions"
        >
          <Ellipsis aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end" data-wb-calm-overlay="menu">
          <MenuItem onClick={snooze}>Not Now (3 Days)</MenuItem>
          <MenuItem onClick={showDetails}>See the Details</MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );
  const sheet = (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetPopup
        data-wb-calm-overlay="sheet"
        initialFocus={sheetTitle}
        finalFocus={() => {
          const target = returnFocus.current;
          returnFocus.current = null;
          return target?.isConnected && target !== document.body
            ? target
            : onSheetClose
              ? true
              : trigger.current;
        }}
        keepMounted={visited}
      >
        <div className="calm-decision-sheet">
          <SheetHeader>
            <SheetTitle ref={sheetTitle} tabIndex={-1}>
              {title}
            </SheetTitle>
            <SheetDescription>{copy.sheetSubtitle ?? copy.ask}</SheetDescription>
          </SheetHeader>
          <div className="calm-decision-body">
            {visited && source.kind === "approval" && (
              <AgentApprovalCards
                environmentId={environmentId}
                approvals={[source.approval]}
                calm
              />
            )}
            {visited && source.kind === "task" && (
              <AgentTaskCard
                environmentId={environmentId}
                item={source.task}
                agent={owner}
                nowMs={Date.parse(`${minute}:00Z`)}
                result={handled?.result ?? null}
                onOpen={openThread}
                calm
              />
            )}
            {visited && source.kind === "pr" && (
              <WaitingPullRequestCard
                environmentId={environmentId}
                pr={{ ...source.pr, title, repo: calmText(source.pr.repo, "Repository") }}
                calm
              />
            )}
            {visited && source.kind === "externalInbox" && (
              <WaitingExternalQuestionCard
                environmentId={environmentId}
                question={source.question}
                onAnswered={() => {
                  setOpen(false);
                  onActionComplete?.();
                }}
                calm
              />
            )}
            {source.kind === "voice" && (
              <>
                <p>
                  {calmText(source.ask.why, "Finish this request on screen, then mark it done.")}
                </p>
                <div className="calm-decision-tools">
                  <Button size="sm" disabled={voiceDone} onClick={finishVoice}>
                    Done
                  </Button>
                </div>
              </>
            )}
            {(source.kind === "approval" || source.kind === "task") && (
              <div className="calm-decision-tools">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={
                    !(source.kind === "approval" ? source.approval.threadId : source.task.threadId)
                  }
                  onClick={() => {
                    const threadId =
                      source.kind === "approval" ? source.approval.threadId : source.task.threadId;
                    if (threadId) openThread({ environmentId, threadId }, agentId);
                  }}
                >
                  Open Thread
                </Button>
              </div>
            )}
            <div className="calm-decision-tools">
              <Button size="sm" variant="outline" onClick={snooze}>
                Not Now (3 Days)
              </Button>
            </div>
            {visited && (
              <details className="calm-decision-evidence">
                <summary>Technical Details</summary>
                <pre>{JSON.stringify(source, null, 2)}</pre>
              </details>
            )}
          </div>
        </div>
      </SheetPopup>
    </Sheet>
  );
  return onSheetClose ? (
    sheet
  ) : (
    <li className="calm-row" data-selected={selected ? "true" : undefined} onMouseEnter={onSelect}>
      {row}
      {sheet}
    </li>
  );
}
