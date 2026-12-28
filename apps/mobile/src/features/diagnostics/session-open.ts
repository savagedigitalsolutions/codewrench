import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Platform } from "react-native";

import { scopedThreadKey } from "../../lib/scopedEntities";

type RowState = "cached" | "syncing" | "confirmed" | "legacy";
interface Sample {
  firstRowsMs: number;
  firstRowsState: RowState;
  syncedMs: number | null;
}

// Only the in-flight selection needs an identity. The local copy report gets
// elapsed times and fixed categories, never keys, wall times, or payloads.
interface SessionOpen {
  key: string;
  visible: (state: RowState) => void;
  cancel: () => void;
}
const recent: Sample[] = [];
let active: SessionOpen | null = null;

export function startSessionOpen(environmentId: EnvironmentId, threadId: ThreadId) {
  if (Platform.OS !== "ios" || Platform.isPad) return;
  active?.cancel();
  const started = performance.now();
  let sample: Sample | undefined;
  const attempt: SessionOpen = {
    key: scopedThreadKey(environmentId, threadId),
    cancel() {
      if (active !== attempt) return;
      clearTimeout(timeout);
      active = null;
    },
    visible(state) {
      if (active !== attempt) return;
      const elapsed = Math.round(performance.now() - started);
      if (!sample) {
        sample = { firstRowsMs: elapsed, firstRowsState: state, syncedMs: null };
        recent.unshift(sample);
        if (recent.length > 10) recent.pop();
      }
      if (state === "confirmed") sample.syncedMs = elapsed;
      if (state === "confirmed" || state === "legacy") attempt.cancel();
    },
  };
  const timeout = setTimeout(attempt.cancel, 60_000);
  active = attempt;
}

export function sessionOpenFor(key: string | null) {
  return active?.key === key ? active : null;
}

export function visibleRowState(
  detail: Pick<EnvironmentThreadState, "status" | "resumeCompletion">,
): RowState | null {
  switch (detail.status) {
    case "cached":
      return "cached";
    case "synchronizing":
      // May be a local snapshot or a fresh bootstrap waiting for replay.
      return "syncing";
    case "live":
      // Retained live data stays live while cursor resume is pending.
      return detail.resumeCompletion === "pending"
        ? "cached"
        : (detail.resumeCompletion ?? "legacy");
    default:
      return null;
  }
}

export function formatSessionOpenReport(): string {
  if (!recent.length) return "";
  return [
    "\n\nSession Opens (Newest First)",
    ...recent.map(
      (sample) =>
        `First Rows ${sample.firstRowsMs} ms (${sample.firstRowsState}), Synced ${sample.syncedMs === null ? "unconfirmed" : `${sample.syncedMs} ms`}`,
    ),
  ].join("\n");
}
