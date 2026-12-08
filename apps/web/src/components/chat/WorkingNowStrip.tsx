import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  isParentThreadRelationship,
} from "@t3tools/client-runtime/state/thread-relationships";
import type {
  EnvironmentId,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import { useEffect, useMemo, useState } from "react";

import { useThreadShells } from "../../state/entities";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";
import { BotIcon } from "lucide-react";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { ActivityShimmerOverlay } from "./ActivityShimmerOverlay";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { HelperQuestionLink } from "./QuestionLink";
import {
  deriveWorkingNow,
  describeWorkingAgentsLine,
  stalledWorkingNowHelpers,
  workingAgentsLineProviders,
  type WorkingNowChildShell,
  type WorkingNowHelper,
} from "./workingNow.logic";

const TICK_MS = 10_000;

interface WorkingNowSource {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  /** The environment is connected and current; otherwise rows keep details but claim nothing. */
  readonly connectionConfirmed: boolean;
}

/**
 * The helpers a thread is waiting on. Subscribing to every shell happens in the components
 * below, not in ChatView, so child updates repaint only them.
 */
function useWorkingNowHelpers(source: WorkingNowSource): ReadonlyArray<WorkingNowHelper> {
  const threadShells = useThreadShells();
  return useMemo(() => {
    const environmentShells = threadShells.filter(
      (thread) => thread.environmentId === source.environmentId,
    );
    const parentShell = environmentShells.find((thread) => thread.id === source.threadId);
    const graph = deriveThreadRelationshipGraph({
      threads: environmentShells.map((thread) => thread.source),
      projection: source.projection,
    });
    const childThreadIds = immediateThreadRelationships(graph, source.threadId)
      .filter(
        ({ edge }) =>
          edge.kind === "subagent" && !isParentThreadRelationship(edge, source.threadId),
      )
      .map(({ threadId }) => threadId);
    return deriveWorkingNow({
      subagents: source.projection?.subagents ?? [],
      childThreadIds,
      pendingBackgroundTasks: source.pendingBackgroundTasks,
      shellsById: new Map<ThreadId, WorkingNowChildShell>(
        environmentShells.map((thread) => [thread.id, thread]),
      ),
      connectionConfirmed: source.connectionConfirmed,
      parentProviderInstanceId: parentShell
        ? (parentShell.runtime?.providerInstanceId ??
          parentShell.modelSelection?.instanceId ??
          null)
        : null,
      // Ages come from the line's own clock; the list itself does not depend on it.
      now: 0,
    }).helpers;
  }, [
    source.connectionConfirmed,
    source.environmentId,
    source.pendingBackgroundTasks,
    source.projection,
    source.threadId,
    threadShells,
  ]);
}

/**
 * Renders nothing; tells ChatView whether the line has helpers, so a delegation record that
 * still says "running" over an idle child never shows an empty line.
 */
export function WorkingNowPresence(
  props: WorkingNowSource & { readonly onChange: (hasHelpers: boolean) => void },
) {
  const hasHelpers = useWorkingNowHelpers(props).length > 0;
  const { onChange } = props;
  useEffect(() => onChange(hasHelpers), [hasHelpers, onChange]);
  return null;
}

/** Ages and the stall warning move on their own; nothing else needs to re-render for them. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(id);
  }, []);
  return now;
}

/**
 * One quiet line under the last message: which providers are working, and how many agents.
 * Clicking it opens the Agents panel, where each helper can be opened, watched or stopped.
 */
export function WorkingAgentsLine(
  props: WorkingNowSource & {
    readonly providerEntryByInstanceId: ReadonlyMap<string, ProviderInstanceEntry>;
    readonly onOpenAgents: () => void;
  },
) {
  const helpers = useWorkingNowHelpers(props);
  const now = useNow();
  if (helpers.length === 0) return null;
  const { lead, counts, running } = describeWorkingAgentsLine(helpers);
  const stalledCount = stalledWorkingNowHelpers(helpers, now).length;
  const needsInput = helpers.some(
    (helper) => helper.needsInput === true || helper.state === "needs-input",
  );
  const providers = workingAgentsLineProviders(helpers);
  const logos = providers.instanceIds.flatMap((instanceId) => {
    const entry = props.providerEntryByInstanceId.get(instanceId);
    return entry ? [entry] : [];
  });
  const showBot = logos.length === 0;
  const warning = needsInput ? "Needs your input" : stalledCount > 0 ? "Quiet for 15 min" : null;
  const label = `${counts} ${running ? "working" : "in the background"}${warning ? `, ${warning.toLowerCase()}` : ""}, open Agents`;

  return (
    <div className="flex max-w-full min-w-0 items-center gap-1">
      <button
        type="button"
        data-working-agents-line=""
        aria-label={label}
        onClick={props.onOpenAgents}
        className="flex min-h-6 max-w-full items-center gap-2 rounded-md px-1 text-start text-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span aria-hidden className="flex shrink-0 items-center">
          {showBot ? (
            <BotIcon className="size-4" />
          ) : (
            logos.map((entry, index) => (
              <span
                key={entry.instanceId}
                className={cn(
                  "inline-flex size-5 items-center justify-center rounded-full bg-background ring-2 ring-background",
                  index > 0 && "-ms-1.5",
                )}
              >
                <ProviderInstanceIcon
                  driverKind={entry.driverKind}
                  icon={entry.icon}
                  displayName={entry.displayName}
                  accentColor={entry.accentColor}
                  acpRegistryAgentId={entry.acpRegistryAgentId}
                  acpRegistryIconUrl={entry.acpRegistryIconUrl}
                  showBadge={false}
                  iconClassName="size-3.5"
                />
              </span>
            ))
          )}
        </span>
        <span
          className="relative shrink-0 overflow-hidden whitespace-nowrap"
          ref={running ? observeVisibleAnimation : undefined}
        >
          {lead}
          {running ? <ActivityShimmerOverlay>{lead}</ActivityShimmerOverlay> : null}
        </span>
        <span className="min-w-0 truncate">· {counts}</span>
        {warning && !needsInput ? (
          <span role="status" className="shrink-0 font-medium text-warning-foreground">
            · {warning}
          </span>
        ) : null}
      </button>
      {needsInput ? (
        // Its own control: it opens the helper's question, not the Agents panel.
        <HelperQuestionLink
          environmentId={props.environmentId}
          threadId={props.threadId}
          label="Needs your input"
          className="shrink-0 text-sm font-medium text-warning-foreground"
        >
          <span role="status" className="shrink-0 text-sm font-medium text-warning-foreground">
            · Needs your input
          </span>
        </HelperQuestionLink>
      ) : null}
    </div>
  );
}
