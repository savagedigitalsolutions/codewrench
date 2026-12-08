import type { EnvironmentId, SignInApproval } from "@t3tools/contracts";
import { Monitor, Play, RotateCw } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { ComputerLiveView } from "../computers/ComputerLiveView";
import { openComputerLiveView } from "../computers/openComputerLiveView";
import { useCanControlComputer } from "../computers/useCanControlComputer";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Spinner } from "../ui/spinner";
import { useSignInDone } from "../workbench/AgentApprovalCards";
import { computerPanelNotice, type PanelComputerState } from "./threadPanelSurface.logic";
import type { ThreadComputer } from "./useThreadComputer";

const AGENT_NAME = "The agent";

/**
 * The agent's computer in the browser panel: what the agent sees, in the place the owner looks.
 * A waiting sign-in sits on top with its own Done, and every state short of a live screen says
 * what happened and offers the next step.
 */
export function ThreadComputerPanel({
  environmentId,
  computer,
  visible,
}: {
  environmentId: EnvironmentId;
  computer: ThreadComputer;
  visible: boolean;
}) {
  const canControl = useCanControlComputer(environmentId);
  const [control, setControl] = useState(false);
  const cards = computer.signInCards.filter((card) => card.computerAgentId);

  // Agent actions are refused while a viewer holds control, so the end of a sign-in, on whichever
  // device or card, gives the screen back. A hidden panel keeps no control it cannot show.
  const waiting = cards.length > 0;
  const wasWaiting = useRef(waiting);
  useEffect(() => {
    if ((wasWaiting.current && !waiting) || !visible) setControl(false);
    wasWaiting.current = waiting;
  }, [visible, waiting]);

  const { state, agentId } = computer;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {cards.map((card) => (
        <SignInBar
          key={card.id}
          environmentId={environmentId}
          card={card}
          beforeDone={() => setControl(false)}
        />
      ))}
      <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
        {state.kind === "running" ? (
          visible && agentId !== null ? (
            <ComputerLiveView
              key={agentId}
              environmentId={environmentId}
              agentId={agentId}
              agentName={AGENT_NAME}
              canControl={canControl}
              fill
              control={control}
              onControlChange={setControl}
              onConnectionLost={computer.refresh}
            />
          ) : null
        ) : (
          <ComputerNotice environmentId={environmentId} computer={computer} state={state} />
        )}
      </div>
    </div>
  );
}

function SignInBar({
  environmentId,
  card,
  beforeDone,
}: {
  environmentId: EnvironmentId;
  card: SignInApproval;
  beforeDone: () => void;
}) {
  const { done, busy, error } = useSignInDone(environmentId);
  return (
    <section
      aria-label={`Sign in at ${card.host}`}
      className="flex shrink-0 flex-col gap-1.5 border-b bg-warning/8 px-3 py-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-sm font-medium wrap-anywhere">Sign in at {card.host}</p>
        <Button
          size="sm"
          disabled={busy}
          onClick={() => {
            beforeDone();
            void done(card.id);
          }}
        >
          Done
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Press Take control, sign in on the screen below, then press Done. The agent then checks the
        page.
      </p>
      {error !== null && (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      )}
    </section>
  );
}

function ComputerNotice({
  environmentId,
  computer,
  state,
}: {
  environmentId: EnvironmentId;
  computer: ThreadComputer;
  state: Exclude<PanelComputerState, { readonly kind: "running" }>;
}) {
  const { agentId, startError } = computer;
  const notice = computerPanelNotice(state);
  let action: ReactNode = null;
  if (notice.action === "start" && agentId !== null) {
    action = (
      <Button size="sm" onClick={() => void computer.start()}>
        <Play aria-hidden />
        Start computer
      </Button>
    );
  } else if (notice.action === "retry") {
    action = (
      <Button size="sm" variant="outline" onClick={computer.refresh}>
        <RotateCw aria-hidden />
        Try again
      </Button>
    );
  } else if (notice.action === "manage" && agentId !== null) {
    action = (
      <Button
        size="sm"
        variant="outline"
        onClick={() => openComputerLiveView(environmentId, agentId)}
      >
        <Monitor aria-hidden />
        Open Computers
      </Button>
    );
  }
  return (
    <Empty className="min-h-0 overflow-y-auto">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          {notice.busy ? <Spinner /> : <Monitor aria-hidden />}
        </EmptyMedia>
        <EmptyTitle role="status">{notice.title}</EmptyTitle>
        <EmptyDescription>{startError ?? notice.detail}</EmptyDescription>
      </EmptyHeader>
      {action}
    </Empty>
  );
}
