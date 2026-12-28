import { computerFailureMessage } from "@t3tools/client-runtime/state/computers";
import {
  SHARED_BROWSER_AGENT_ID,
  type ComputerCommand,
  type ComputerListResult,
  type ComputerStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { Eye, EyeOff, Monitor, Play, Square } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { computersEnvironment } from "../../state/computers";
import { useThreadShells } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { BringSignInsButton } from "./BringSignIns";
import { ComputerLiveView } from "./ComputerLiveView";
import { computerCards, groupComputerCards, stateLabel } from "./computers.logic";
import { useCanControlComputer } from "./useCanControlComputer";

const REFRESH_MS = 15_000;
/** The panel can load before the connection is up, and someone may be waiting for the screen. */
const RETRY_MS = 2_000;

/**
 * Every agent's own computer: whether it runs, start and stop, and the live view in place.
 * Agents without a computer yet are listed so one can be started for them. A computer can also
 * belong to a conversation rather than an agent, and is named after it.
 */
export function ComputersPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly agents: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}) {
  const { environmentId } = props;
  const run = useAtomCommand(computersEnvironment.command, { reportFailure: false });
  const isOwner = useCanControlComputer(environmentId);
  const [list, setList] = useState<ComputerListResult | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{
    readonly agentId: string;
    readonly message: string;
  } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const threads = useThreadShells();
  const threadTitles = useMemo(
    () =>
      new Map(
        threads
          .filter((thread) => thread.environmentId === environmentId)
          .map((thread) => [thread.id as string, thread.title]),
      ),
    [threads, environmentId],
  );
  // "Open Computers" lands here with that computer's screen open, starting it first if it must.
  const focused = useWorkbenchStore((state) => state.focusedComputerAgentId);
  const [watching, setWatching] = useState<string | null>(focused);
  const [opened, setOpened] = useState<string | null>(focused);
  const startOpened = useRef<string | null>(focused);
  useEffect(() => {
    if (focused === null) return;
    setWatching(focused);
    setOpened(focused);
    startOpened.current = focused;
    useWorkbenchStore.getState().clearFocusedComputer();
  }, [focused]);

  const send = useCallback(
    async (input: ComputerCommand) => {
      const result = await run({ environmentId, input });
      if (result._tag === "Success") {
        setList(result.value);
        if (input._tag === "list") setListError(null);
      } else if (!isAtomCommandInterrupted(result)) {
        const message = computerFailureMessage(squashAtomCommandFailure(result));
        // Kept apart so the refresh that follows a failed start does not wipe its reason.
        if (input._tag === "list") setListError(message);
        else setActionError({ agentId: input.agentId, message });
      }
    },
    [environmentId, run],
  );

  const unreachable = listError !== null;
  useEffect(() => {
    void send({ _tag: "list" });
    const everyMs = unreachable ? RETRY_MS : REFRESH_MS;
    const timer = setInterval(() => void send({ _tag: "list" }), everyMs);
    return () => clearInterval(timer);
  }, [send, unreachable]);

  const act = async (agentId: string, tag: "start" | "stop") => {
    setBusy(agentId);
    setActionError(null);
    await send({ _tag: tag, agentId });
    setBusy(null);
    if (tag === "stop" && watching === agentId) setWatching(null);
  };

  useEffect(() => {
    const agentId = startOpened.current;
    if (agentId === null || list === null) return;
    startOpened.current = null;
    if (!list.enabled || list.setupNeeded !== null) return;
    const state = list.computers.find((computer) => computer.agentId === agentId)?.state;
    if (state !== "running" && state !== "starting") void act(agentId, "start");
  });

  if (list === null && listError === null && actionError === null) {
    return (
      <div className="grid gap-3 sm:grid-cols-2" aria-busy>
        <Skeleton className="h-28" />
        <Skeleton className="h-28" />
      </div>
    );
  }

  const cards = computerCards(props.agents, list?.computers ?? [], { threadTitles, opened });
  // A start that failed stops mattering once that computer runs after all.
  const failedState = cards.find((card) => card.agentId === actionError?.agentId)?.status?.state;
  const error =
    (failedState === "running" || failedState === "starting" ? null : actionError?.message) ??
    listError;
  return (
    <div className="flex flex-col gap-4">
      {list !== null && !list.enabled && (
        <Alert variant="info">
          <AlertTitle>Agent computers are off</AlertTitle>
          <AlertDescription>
            Turn them on in Agents &gt; Manage &gt; Director switches to give each agent its own
            desktop.
          </AlertDescription>
        </Alert>
      )}
      {list?.setupNeeded != null && (
        <Alert variant="warning">
          <AlertTitle>Setup needed on the server</AlertTitle>
          <AlertDescription>{list.setupNeeded}</AlertDescription>
        </Alert>
      )}
      {error !== null && (
        <Alert variant="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {cards.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Monitor aria-hidden />
            </EmptyMedia>
            <EmptyTitle>No agents yet</EmptyTitle>
            <EmptyDescription>Each agent you create can have its own computer.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        groupComputerCards(cards).map((group) => (
          <section key={group.key} aria-label={group.label} className="flex flex-col gap-2">
            {/* The shared browser is one card that already has this name. */}
            {group.key !== "shared" && (
              <h3 className="text-sm font-medium text-muted-foreground">{group.label}</h3>
            )}
            <ul className="grid gap-3 lg:grid-cols-2">
              {group.cards.map((card) => (
                <ComputerCard
                  key={card.agentId}
                  environmentId={environmentId}
                  card={card}
                  enabled={list?.enabled === true && list.setupNeeded === null}
                  busy={busy === card.agentId}
                  watching={watching === card.agentId}
                  isOwner={isOwner}
                  onStart={() => act(card.agentId, "start")}
                  onStop={() => act(card.agentId, "stop")}
                  onWatch={(on) => setWatching(on ? card.agentId : null)}
                />
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}

function ComputerCard(props: {
  readonly environmentId: EnvironmentId;
  readonly card: {
    readonly agentId: string;
    readonly name: string;
    readonly status: ComputerStatus | null;
  };
  readonly enabled: boolean;
  readonly busy: boolean;
  readonly watching: boolean;
  readonly isOwner: boolean;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly onWatch: (on: boolean) => void;
}) {
  const { card } = props;
  const state = card.status?.state ?? "absent";
  const running = state === "running";
  const watched = props.watching && running;
  const item = useRef<HTMLLIElement | null>(null);
  // The live screen is sized to fit the window, so bring all of it into view when it opens.
  useEffect(() => {
    if (watched) item.current?.scrollIntoView?.({ block: "nearest" });
  }, [watched]);
  const heading = (
    <>
      <span className="min-w-0 truncate font-medium">{card.name}</span>
      <Badge variant={running ? "success" : state === "unhealthy" ? "error" : "secondary"}>
        {stateLabel(state)}
      </Badge>
      {card.status?.humanInControl === true && <Badge variant="warning">You Have Control</Badge>}
      {card.status?.storage === "shared" && <Badge variant="outline">Shared Storage</Badge>}
    </>
  );
  const actions = (
    <>
      {running ? (
        <>
          <Button size="sm" variant="outline" onClick={() => props.onWatch(!props.watching)}>
            {props.watching ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
            {props.watching ? "Close Live View" : "Watch"}
          </Button>
          <Button size="sm" variant="ghost" disabled={props.busy} onClick={props.onStop}>
            <Square aria-hidden />
            {props.busy ? "Stopping…" : "Stop"}
          </Button>
        </>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={props.busy || !props.enabled}
          onClick={props.onStart}
        >
          <Play aria-hidden />
          {props.busy ? "Starting…" : "Start Computer"}
        </Button>
      )}
      {card.agentId === SHARED_BROWSER_AGENT_ID && props.enabled && (
        <BringSignInsButton environmentId={props.environmentId} />
      )}
    </>
  );
  return (
    <li
      ref={item}
      className="flex min-w-0 flex-col gap-3 rounded-lg border p-3 data-[watching=true]:lg:col-span-2"
      data-watching={props.watching}
    >
      {watched ? (
        <ComputerLiveView
          environmentId={props.environmentId}
          agentId={card.agentId}
          agentName={card.name}
          canControl={props.isOwner}
          heading={heading}
          actions={actions}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {heading}
            <span className="ml-auto text-xs text-muted-foreground">
              {card.status?.lastActiveAt != null
                ? `Used ${formatRelativeTimeLabel(card.status.lastActiveAt)}`
                : null}
            </span>
          </div>
          <div className="flex flex-wrap gap-2">{actions}</div>
        </>
      )}
    </li>
  );
}
