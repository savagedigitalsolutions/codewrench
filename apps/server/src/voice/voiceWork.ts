import { EnvironmentId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import type { RelayAgentAwarenessPhase } from "@t3tools/contracts/relay";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { neverByVoice } from "./voiceDirectorChanges.ts";
import { asksForPrivate, isPrivateMessage } from "./voiceKnowledgeLookup.ts";
import { containsSecret, plainSpeech } from "./voiceMemoryText.ts";

/**
 * Work asked for on a Director call: how it ended, read from states the server already records,
 * and how that is said. Nothing here reads or writes; `VoiceWorkReports` keeps the rows.
 */

export type VoiceWorkKind = "session" | "agent" | "outcome";
export type VoiceWorkState = "open" | "stuck" | "done" | "failed" | "stopped";

export interface VoiceWorkEnding {
  readonly state: Exclude<VoiceWorkState, "open">;
  /** The run, question or outcome behind it. The same key is never reported twice. */
  readonly key: string;
  /** What the phone's switches treat it as, when `state` alone does not say. */
  readonly phase?: RelayAgentAwarenessPhase;
}

/** Whether a row of `director_voice_work` is, or will be, the alert for the ending named `key`. */
export const ownsEnding = (
  row: { readonly state: string; readonly result_key: string | null },
  key: string,
) => row.state === "open" || row.state === "stuck" || row.result_key === key;

/** SQL for whether the run that answers a `director_voice_work` row still waits for its turn. */
export const runQueued = (sql: SqlClient.SqlClient) => sql`EXISTS (
  SELECT 1 FROM orchestration_v2_projection_runs AS run
  WHERE run.run_id = director_voice_work.run_id AND run.status = 'queued')`;

/** What a tap on a result's alert opens, and what a call can be started on. */
export const workTopicId = (id: string) => `work:${id}`;

/** A run that stopped by itself this long ago, with nothing picking it up, needs the owner. */
export const LEFT_STOPPED_MS = 15 * 60_000;

/**
 * How a thread's newest run or question answers a request made at `askedAtMs`. Null while it is
 * still at work, and for anything from before the request.
 */
export const threadEnding = (
  shell: OrchestrationV2ThreadShell,
  askedAtMs: number,
): VoiceWorkEnding | null => {
  const state = projectThreadAwarenessV2({
    environmentId: EnvironmentId.make("voice-work"),
    project: { title: "" },
    thread: shell,
  });
  if (state === null) return null;
  if (state.phase === "waiting_for_input" || state.phase === "waiting_for_approval") {
    const request = shell.pendingRuntimeRequest;
    return request !== null && DateTime.toEpochMillis(request.createdAt) >= askedAtMs
      ? { state: "stuck", key: `asked:${request.id}`, phase: state.phase }
      : null;
  }
  if (state.phase !== "completed" && state.phase !== "failed") return null;
  const endedAt = shell.latestRunCompletedAt;
  if (!endedAt || DateTime.toEpochMillis(endedAt) < askedAtMs) return null;
  return {
    state: state.phase === "completed" ? "done" : "failed",
    key: `${state.phase}:${shell.latestRunId}`,
  };
};

/** Amounts, addresses and numbers a lock screen must not show, whatever they belong to. */
const PERSONAL = /[$€£@]|\d[\d,. ()-]{4,}\d|\b\d[\d,.]*\s?(?:k\b|dollars?|bucks|usd|percent|%)/i;

/** The title as it may be spoken and shown on a locked phone, or empty when it may not be. */
export const safeWorkTitle = (title: string): string => {
  const flat = plainSpeech(title, 80).replace(/[.?!…:;,\s]+$/, "");
  return flat === "Director voice session" ||
    PERSONAL.test(title) ||
    containsSecret(title) ||
    isPrivateMessage(title) ||
    asksForPrivate(title) ||
    neverByVoice(title) !== null
    ? ""
    : flat;
};

const ENDINGS = {
  done: "is done",
  failed: "failed",
  stuck: "is stuck, waiting for your answer",
  /** A run that broke off has no question to answer. */
  brokeOff: "stopped partway and needs a look",
  cancelled: "was cancelled before it finished",
} as const;

/** Marks the ending of a draft message, whose card says where it is. */
export const DRAFT_KEY = "draft:";

/** How a draft message ended. The link is read on the card, never out loud. */
const draftSentence = (title: string, state: VoiceWorkState) => {
  const draft = title === "" ? "The draft you asked for" : `The draft you asked for, ${title},`;
  if (state === "done") return `${draft} is ready, and it was not sent. Its card has the link.`;
  return state === "stuck"
    ? `${draft} needs your answer. Its card says why.`
    : `${draft} was not finished. Its card has the reason.`;
};

/** One spoken sentence, also the body of the alert. */
export const workSentence = (work: {
  readonly kind: VoiceWorkKind;
  readonly title: string;
  readonly state: VoiceWorkState;
  readonly key: string | null;
}): string => {
  if (work.key?.startsWith(DRAFT_KEY)) return draftSentence(work.title, work.state);
  const ending = work.key?.startsWith("interrupted:")
    ? ENDINGS.brokeOff
    : work.key?.startsWith("cancelled:")
      ? ENDINGS.cancelled
      : work.state === "failed" || work.state === "stuck"
        ? ENDINGS[work.state]
        : ENDINGS.done;
  if (work.title === "") return `Something you asked for on a call ${ending}.`;
  return work.kind === "agent"
    ? `The work you asked ${work.title} for ${ending}.`
    : `The ${work.kind === "outcome" ? "outcome" : "job"} you asked for, ${work.title}, ${ending}.`;
};
