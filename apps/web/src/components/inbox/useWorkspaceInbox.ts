import { useAtomValue } from "@effect/atom-react";
import { isAgentOwnedThread } from "@t3tools/client-runtime/state/agent-owned-threads";
import type { EnvironmentId } from "@t3tools/contracts";
import { inboxKeys } from "@t3tools/shared/inboxState";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { useMemo } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useSidebarHideAutomation } from "../../hooks/useSettings";
import { useAgentOwnedThreads } from "../../state/agentOwnedThreads";
import { useThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { resolveInboxState, useInboxStateStore } from "../workbench/inboxStateStore";
import { sessionKey, useWorkbenchPreferences } from "../workbench/workbenchPreferences";
import {
  groupInboxThreads,
  inboxHelpersByThread,
  inboxNotNowKeys,
  inboxThreadKey,
} from "./workspaceInbox.logic";

/** Every environment's Not Now keys, over the subscription the sidebar's Needs You list shares. */
const notNowKeysFamily = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    inboxNotNowKeys(
      (JSON.parse(environmentIds) as ReadonlyArray<EnvironmentId>).map((environmentId) => ({
        environmentId,
        items:
          Option.getOrNull(
            AsyncResult.value(
              get(
                serverEnvironment.agentTasksLive({
                  environmentId,
                  input: { sections: ["needs-you"], completedLimit: 1 },
                }),
              ),
            ),
          )?.sections["needs-you"] ?? [],
      })),
    ),
  ).pipe(Atom.withLabel(`web-inbox-not-now-keys:${environmentIds}`)),
);

function buildInbox(
  threads: ReturnType<typeof useThreadShells>,
  agentOwnedThreads: ReturnType<typeof useAgentOwnedThreads>,
  agentAssignments: ReturnType<typeof useWorkbenchPreferences.getState>["assignments"],
  hideAutomation: boolean,
  nowMinute: string,
  notNowKeys: ReturnType<typeof inboxNotNowKeys>,
  server: ReturnType<typeof useInboxStateStore.getState>["server"],
  pending: ReturnType<typeof useInboxStateStore.getState>["pending"],
) {
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const putOff = new Map<string, ReadonlySet<string>>();
  const putOffIn = (environmentId: string) => {
    const known = putOff.get(environmentId);
    if (known) return known;
    const keys = inboxKeys(resolveInboxState({ server, pending }, environmentId, nowMs).notNow);
    putOff.set(environmentId, keys);
    return keys;
  };
  const helpers = inboxHelpersByThread(threads);
  const groups = groupInboxThreads(threads, {
    nowMs,
    hideAutomation,
    helpers,
    isPutOff: ({ environmentId, id }) => {
      const keys = notNowKeys.get(inboxThreadKey(environmentId, id));
      return keys !== undefined && keys.every((key) => putOffIn(environmentId).has(key));
    },
    isAgentOwned: ({ environmentId, id }) =>
      isAgentOwnedThread(agentOwnedThreads, environmentId, id) ||
      agentAssignments[sessionKey(environmentId, id)] !== undefined,
    isAsking: ({ environmentId, id }) => notNowKeys.has(inboxThreadKey(environmentId, id)),
  });
  return { groups, helpers, notNowKeys };
}

type BuildInput = Parameters<typeof buildInbox>;
let last: { readonly input: BuildInput; readonly value: ReturnType<typeof buildInbox> } | null =
  null;

/** The sidebar count, the Needs You list and the Inbox read the same inputs, so they share one pass. */
function sharedInbox(...input: BuildInput) {
  if (!last || last.input.some((value, index) => value !== input[index])) {
    last = { input, value: buildInbox(...input) };
  }
  return last.value;
}

const NO_INBOX: ReturnType<typeof buildInbox> = {
  groups: { decide: [], issues: [], working: [], finished: [], later: [] },
  helpers: new Map(),
  notNowKeys: new Map(),
};

/**
 * The Inbox groups over the sessions the sidebar lists and the agents' own that need the user, the
 * helpers at work for each one, and the keys Not Now puts off. Empty, and asking the servers
 * nothing, when not `enabled`.
 */
export function useWorkspaceInbox(enabled = true) {
  const threads = useThreadShells();
  const agentOwnedThreads = useAgentOwnedThreads();
  const agentAssignments = useWorkbenchPreferences((state) => state.assignments);
  const [hideAutomation] = useSidebarHideAutomation();
  const nowMinute = useNowMinute();
  const { environments } = useEnvironments();
  const notNowKeys = useAtomValue(
    notNowKeysFamily(
      JSON.stringify(
        environments
          .filter(
            ({ serverConfig }) =>
              enabled && serverConfig?.environment.capabilities.agentTasks === true,
          )
          .map(({ environmentId }) => environmentId),
      ),
    ),
  );
  const server = useInboxStateStore((state) => state.server);
  const pending = useInboxStateStore((state) => state.pending);

  return useMemo(
    () =>
      enabled
        ? sharedInbox(
            threads,
            agentOwnedThreads,
            agentAssignments,
            hideAutomation,
            nowMinute,
            notNowKeys,
            server,
            pending,
          )
        : NO_INBOX,
    [
      enabled,
      agentAssignments,
      agentOwnedThreads,
      hideAutomation,
      notNowKeys,
      nowMinute,
      pending,
      server,
      threads,
    ],
  );
}
