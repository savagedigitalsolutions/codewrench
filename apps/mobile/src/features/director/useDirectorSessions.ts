import { createSessionRefresh } from "@t3tools/client-runtime/state/shell";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  WS_METHODS,
  type DirectorSessionRow,
  type DirectorSessionsScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { calmText } from "@t3tools/shared/calmInbox";
import * as Cause from "effect/Cause";
import { useIsFocused } from "@react-navigation/native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { AppState } from "react-native";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSnapshotAtom } from "../../state/shell";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentQuery } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

const listSessions = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "mobile:director:sessions:list",
  tag: WS_METHODS.directorSessionsList,
  staleTimeMs: 0,
});
const actOnSession = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:director:sessions:act",
  tag: WS_METHODS.directorSessionsAct,
});

const empty: readonly DirectorSessionRow[] = [];
const success = {
  resume: "Resume Requested",
  archive: "Archive Requested",
  settle: "Settle Requested",
  stop: "Session Stopped",
};
type Action = keyof typeof success;
type Request =
  | { action: Action; threadId: ThreadId }
  | { action: "archive-all"; threadIds: readonly ThreadId[] };
type Notice = { text: string; technical: string | null };
function sessionCount(count: number) {
  return count + (count === 1 ? " Session" : " Sessions");
}

/** The owner RPC checks each session again before changing it, including during Archive All. */
export function useDirectorSessions(
  environmentId: EnvironmentId,
  scope: typeof DirectorSessionsScope.Type = "agents",
) {
  const query = useEnvironmentQuery(listSessions({ environmentId, input: { scope } }));
  const refreshIfIdle = useEffectEvent(() => {
    if (query.isPending) return false;
    query.refresh();
    return true;
  });
  const focused = useIsFocused();
  const wasHidden = useRef(false);
  useEffect(() => {
    if (!focused) {
      wasHidden.current = true;
      return;
    }
    const scheduler = createSessionRefresh(
      () => refreshIfIdle(),
      !wasHidden.current && AppState.currentState === "active",
      {
        now: Date.now,
        defer: (read, delay) => {
          const timer = setTimeout(read, delay);
          return () => clearTimeout(timer);
        },
      },
    );
    wasHidden.current = false;
    scheduler.setActive(AppState.currentState === "active");
    const listener = AppState.addEventListener("change", (state) =>
      scheduler.setActive(state === "active"),
    );
    const snapshot = environmentSnapshotAtom(environmentId);
    let threads = appAtomRegistry.get(snapshot)?.threads;
    const unsubscribe = appAtomRegistry.subscribe(snapshot, () => {
      const next = appAtomRegistry.get(snapshot)?.threads;
      if (next === threads) return;
      threads = next;
      if (next) scheduler.changed();
    });
    return () => {
      unsubscribe();
      scheduler.dispose();
      listener.remove();
    };
  }, [environmentId, focused]);
  const send = useAtomCommand(actOnSession, { reportFailure: false, reportDefect: false });
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const inFlight = useRef(false);
  const [pending, setPending] = useState<Request | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  async function act(request: Request) {
    if (inFlight.current) return;
    const ids = request.action === "archive-all" ? new Set(request.threadIds) : [request.threadId];
    inFlight.current = true;
    setPending(request);
    setNotice(null);
    const failures: string[] = [];
    const reasons = new Set<string>();
    let accepted = 0;
    try {
      for (const threadId of ids) {
        const response =
          request.action === "stop"
            ? await interrupt({ environmentId, input: { threadId } })
            : await send({
                environmentId,
                input: {
                  threadId,
                  action: request.action === "archive-all" ? "archive" : request.action,
                },
              });
        if (response._tag === "Success") {
          accepted++;
          continue;
        }
        const error = Cause.squash<unknown>(response.cause);
        const detail =
          error &&
          typeof error === "object" &&
          "detail" in error &&
          typeof error.detail === "string"
            ? error.detail
            : null;
        failures.push(detail ?? String(error));
        const reason = calmText(detail, "");
        if (reason) reasons.add(reason);
      }
      let text: string;
      if (request.action === "archive-all") {
        text = "Archive Requested for " + sessionCount(accepted) + ".";
        if (failures.length)
          text += " " + sessionCount(failures.length) + " Could Not Be Archived.";
      } else if (!failures.length) {
        text = success[request.action];
      } else {
        text = reasons.size ? "" : "Could Not Change This Session. Open the Thread to Review It.";
      }
      setNotice({
        text: [text, ...reasons].filter(Boolean).join(" "),
        technical: failures.join("\n") || null,
      });
      if (accepted) query.refresh();
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  }

  return {
    sessions: query.data?.sessions ?? empty,
    loading: query.data === null && !query.error,
    error: query.error,
    refresh: query.refresh,
    act,
    pending,
    notice,
  };
}
