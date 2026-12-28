import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { environmentSnapshotAtom } from "../../../state/shell";
import { createSessionRefresh } from "@t3tools/client-runtime/state/shell";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  ThreadId,
  WS_METHODS,
  type DirectorSessionRow,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { connectionAtomRuntime } from "../../../connection/runtime";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { calmText } from "./calmInbox.logic";

export type DirectorSession = DirectorSessionRow;
type SessionAction = "resume" | "settle" | "archive";
const empty: ReadonlyArray<DirectorSession> = [];
const listSessions = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:director:sessions:list",
  tag: WS_METHODS.directorSessionsList,
  staleTimeMs: 0,
});
const actOnSession = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:director:sessions:act",
  tag: WS_METHODS.directorSessionsAct,
});
const success = {
  resume: "Resume Requested",
  settle: "Mark Handled Requested",
  archive: "Archive Requested",
};

function refusalDetail(cause: Cause.Cause<unknown>) {
  const error = Cause.squash(cause);
  return error && typeof error === "object" && "detail" in error && typeof error.detail === "string"
    ? error.detail
    : null;
}

/** Server-owned session groups and guarded actions; refusals never change the local list. */
export function useDirectorSessions(
  environmentId: EnvironmentId | null,
  scope: "agents" | "all" = "all",
) {
  const query = useEnvironmentQuery(
    environmentId ? listSessions({ environmentId, input: { scope } }) : null,
  );
  const refreshIfIdle = useEffectEvent(() => {
    if (query.isPending) return false;
    query.refresh();
    return true;
  });
  useEffect(() => {
    if (!environmentId) return;
    const scheduler = createSessionRefresh(() => refreshIfIdle(), !document.hidden, {
      now: Date.now,
      defer: (read, delay) => {
        const timer = setTimeout(read, delay);
        return () => clearTimeout(timer);
      },
    });
    const visibility = () => scheduler.setActive(!document.hidden);
    document.addEventListener("visibilitychange", visibility);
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
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [environmentId]);
  const send = useAtomCommand(actOnSession, { reportFailure: false, reportDefect: false });
  const inFlight = useRef(false);
  const [result, setResult] = useState<{
    environmentId: EnvironmentId;
    pending: string | null;
    feedback: string | null;
    technical: string | null;
  } | null>(null);
  const refresh = query.refresh;
  const act = async (threadId: string, action: SessionAction) => {
    if (!environmentId || inFlight.current) return false;
    inFlight.current = true;
    setResult({ environmentId, pending: threadId, feedback: null, technical: null });
    try {
      const response = await send({
        environmentId,
        input: { threadId: ThreadId.make(threadId), action },
      });
      if (response._tag === "Failure") {
        const detail = refusalDetail(response.cause);
        setResult({
          environmentId,
          pending: null,
          feedback: calmText(
            detail,
            "This session could not be changed. Open it to review what needs your attention.",
          ),
          technical: detail ?? String(Cause.squash(response.cause)),
        });
        return false;
      }
      setResult({ environmentId, pending: null, feedback: success[action], technical: null });
      refresh();
      return true;
    } finally {
      inFlight.current = false;
    }
  };
  const archiveAll = async (threadIds: ReadonlyArray<string>) => {
    if (!environmentId || inFlight.current || threadIds.length === 0) return;
    inFlight.current = true;
    setResult({ environmentId, pending: "archive-all", feedback: null, technical: null });
    let accepted = 0;
    const failures: string[] = [];
    const reasons = new Set<string>();
    try {
      for (const threadId of new Set(threadIds)) {
        const response = await send({
          environmentId,
          input: { threadId: ThreadId.make(threadId), action: "archive" },
        });
        if (response._tag === "Success") accepted++;
        else {
          const detail = refusalDetail(response.cause);
          failures.push(detail ?? String(Cause.squash(response.cause)));
          const reason = calmText(detail, "");
          if (reason) reasons.add(reason);
        }
      }
      setResult({
        environmentId,
        pending: null,
        feedback: `Archive Requested for ${accepted} ${accepted === 1 ? "Session" : "Sessions"}.${failures.length ? ` ${failures.length} ${failures.length === 1 ? "Session Could" : "Sessions Could"} Not Be Archived.` : ""}${reasons.size ? " " + [...reasons].join(" ") : ""}`,
        technical: failures.length ? failures.join("\n") : null,
      });
      if (accepted) refresh();
    } finally {
      inFlight.current = false;
    }
  };
  const current = result?.environmentId === environmentId ? result : null;
  return {
    sessions: query.data?.sessions ?? empty,
    loading: query.isPending && query.data === null,
    error: query.error,
    refresh,
    act,
    archiveAll,
    pending: current?.pending ?? null,
    feedback: current?.feedback ?? null,
    technical: current?.technical ?? null,
  };
}
