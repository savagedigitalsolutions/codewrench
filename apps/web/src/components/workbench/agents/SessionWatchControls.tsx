/* oxlint-disable shadcn/no-unknown-classes -- The shared Calm Inbox classes are defined in workbench.css. */
import { type OrchestrationV2ThreadProjection, type ScopedThreadRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { useId, useRef, useState } from "react";

import { openVoiceConversation } from "../../../voice/voiceActions";
import { newMessageId } from "../../../lib/utils";
import type { workStatus } from "@t3tools/client-runtime/voice-conversation/work-updates";
import { useServerConfigs } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Button } from "../../ui/button";
import { Textarea } from "../../ui/textarea";
import { useWorkbenchStartTurn } from "../useWorkbenchStartTurn";
import { calmText, titleCaseLabel } from "./calmInbox.logic";

import { useDirectorBoard } from "./useDirector2";

/** Uses the composer's send path and only offers handoff when the board permits reassignment. */
export function SessionWatchControls({
  target,
  projection,
  status,
}: {
  target: ScopedThreadRef;
  projection: OrchestrationV2ThreadProjection;
  status: ReturnType<typeof workStatus>;
}) {
  const id = useId();
  const enabled = useServerConfigs().get(target.environmentId)?.settings.director2
    ?.voiceDirectorCall;

  const startTurn = useWorkbenchStartTurn();
  const reassign = useAtomCommand(serverEnvironment.directorCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const running = status === "Working";
  const waiting = status === "Waiting on You";
  const canSteer = running || status === "Ready";
  // A running session cannot be handed off. Leave both subscriptions idle.
  const checkHandoff =
    status === "Ready" ||
    ((status === "Queued" || waiting) &&
      !projection.runs.some((run) => ["running", "starting", "preparing"].includes(run.status)));
  const board = useDirectorBoard(target.environmentId, checkHandoff);
  const item = checkHandoff
    ? board.data?.items.find((candidate) => candidate.threadId === target.threadId)
    : undefined;
  const eligible = item && (item.state === "queued" || item.state === "needs_owner");
  const agents = useEnvironmentQuery(
    eligible
      ? serverEnvironment.agentList({ environmentId: target.environmentId, input: {} })
      : null,
  );
  const destinations = eligible
    ? (agents.data?.filter(
        (agent) =>
          !agent.archivedAt &&
          agent.profile.id !== item.laneAgentId &&
          board.data?.lanes.some((lane) => lane.agentId === agent.profile.id && !lane.paused),
      ) ?? [])
    : [];
  const canReassign = eligible && destinations.length > 0;
  const [note, setNote] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [technical, setTechnical] = useState<string | null>(null);
  // A held start can be stopped but cannot receive steering or handoff yet.
  if (status === "Queued" && !checkHandoff && !note && !busy && !feedback) return null;
  return (
    <div className="watch-controls">
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          const text = note.trim();
          if (!text || !canSteer || inFlight.current) return;
          inFlight.current = true;
          setBusy(true);
          setFeedback(null);
          setTechnical(null);
          try {
            const result = await startTurn({
              environmentId: target.environmentId,
              input: {
                threadId: target.threadId,
                message: { messageId: newMessageId(), role: "user", text, attachments: [] },
                modelSelection: projection.thread.modelSelection,
                runtimeMode: projection.thread.runtimeMode,
                interactionMode: projection.thread.interactionMode,
                ...(running ? { dispatchMode: "steer" as const } : {}),
              },
            });
            if (result._tag === "Success") {
              setNote("");
              setFeedback("Note Sent");
            } else {
              setFeedback("Your note could not be sent. It is kept here so you can try again.");
              setTechnical(String(Cause.squash(result.cause)));
            }
          } catch {
            setFeedback("Delivery unconfirmed. Check the thread before retrying.");
          } finally {
            inFlight.current = false;
            setBusy(false);
          }
        }}
      >
        <Textarea
          unstyled
          id={`${id}-note`}
          aria-label="Message This Session"
          rows={2}
          placeholder={running ? "Guide the agent…" : "Message the agent…"}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              (event.metaKey || event.ctrlKey) &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          value={note}
          disabled={!canSteer || busy}
          maxLength={16000}
          onChange={(event) => {
            setNote(event.target.value);
            setFeedback(null);
            setTechnical(null);
          }}
        />
        {!canSteer && (
          <p className="calm-summary">
            {waiting
              ? "Answer the pending question in the full transcript first."
              : "Open the full transcript to see how this session can continue."}
          </p>
        )}
        <div className="calm-actions">
          {enabled && (
            <Button
              size="lg"
              type="button"
              variant="outline"
              disabled={!canSteer || busy}
              onClick={() =>
                openVoiceConversation({ ...target, kind: "work", name: projection.thread.title })
              }
            >
              Call Director
            </Button>
          )}
          <Button size="lg" type="submit" disabled={!canSteer || busy || !note.trim()}>
            {busy ? "Sending…" : "Send Note"}
          </Button>
        </div>
      </form>
      <div className="calm-actions">
        {canReassign && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            aria-expanded={choosing}
            aria-controls={`${id}-agents`}
            onClick={() => setChoosing(!choosing)}
          >
            Give to Another Agent
          </Button>
        )}
      </div>
      {choosing && canReassign && (
        <div
          id={`${id}-agents`}
          className="calm-actions"
          role="group"
          aria-label="Choose Another Agent"
        >
          {destinations.map((agent) => (
            <Button
              size="sm"
              variant="outline"
              key={agent.profile.id}
              disabled={busy}
              onClick={async () => {
                if (inFlight.current) return;
                inFlight.current = true;
                setBusy(true);
                setFeedback(null);
                setTechnical(null);
                try {
                  const result = await reassign({
                    environmentId: target.environmentId,
                    input: {
                      _tag: "item.reassign",
                      itemId: item.id,
                      laneAgentId: agent.profile.id,
                    },
                  });
                  if (result._tag === "Success") {
                    setChoosing(false);
                    setFeedback("Handoff Requested");
                    board.refresh();
                  } else {
                    setFeedback(
                      "This work could not be handed off. Review its current state in the full transcript.",
                    );
                    setTechnical(String(Cause.squash(result.cause)));
                  }
                } finally {
                  inFlight.current = false;
                  setBusy(false);
                }
              }}
            >
              Give to {titleCaseLabel(calmText(agent.profile.name, "Another Agent"))}
            </Button>
          ))}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setChoosing(false)}>
            Cancel
          </Button>
        </div>
      )}
      {feedback && <p role="status">{feedback}</p>}
      {technical && (
        <details>
          <summary>Technical Details</summary>
          <pre>{technical}</pre>
        </details>
      )}
    </div>
  );
}
