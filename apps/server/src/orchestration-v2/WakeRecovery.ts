import {
  wakeRetryMessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
} from "@t3tools/contracts";

import { makeProviderFailure } from "./ProviderFailure.ts";

/** A run that ended with nothing from the agent: no text, no tool call. */
export const RUN_PRODUCED_NOTHING_CODE = "run_produced_nothing";
/** The process that started a wake turn ended before the turn did. */
export const WAKE_INTERRUPTED_CODE = "wake_interrupted";

/** The wake the adapter already buffered output for. It carries no prompt of its own. */
export const isProviderWake = (
  message: Pick<OrchestrationV2ConversationMessage, "createdBy" | "creationSource">,
): boolean => message.createdBy === "agent" && message.creationSource === "provider";

/** The turn a wake starts when no process is left to attach to, so the agent actually carries on. */
export const wakePromptText = (detail: string): string =>
  `Background work you were waiting on has finished, but its update never reached you: ${detail}\n\n` +
  "Pick up the results and continue the request you were working on. Check what is already done " +
  "before acting, and do not repeat steps that already ran.";

export const runProducedNothingFailure = (): OrchestrationV2ProviderFailure =>
  makeProviderFailure({
    message:
      "The agent stopped here: it ended this run without replying or doing anything. Send a " +
      "message to continue; the conversation history is kept.",
    code: RUN_PRODUCED_NOTHING_CODE,
    class: "provider_error",
  });

export const wakeInterruptedFailure = (): OrchestrationV2ProviderFailure =>
  makeProviderFailure({
    message:
      "The agent stopped here: its process ended while it was working on a background update. " +
      "Send a message to continue; the conversation history is kept.",
    code: WAKE_INTERRUPTED_CODE,
    class: "transport_error",
  });

/**
 * Whether Stop was pressed on or after the latest run someone asked for. Wakes do not count as
 * asking: a Stop ends the process, and every wake it started goes with it.
 */
export function stoppedSinceLatestRequest(input: {
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "userMessageId">>;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "createdBy" | "creationSource">
  >;
  readonly stopItems: ReadonlyArray<{ readonly runId: string | null }>;
  readonly beforeOrdinal: number;
}): boolean {
  const wakes = new Set(
    input.messages.filter((message) => isProviderWake(message)).map((message) => message.id),
  );
  const latestRequest = input.runs.reduce(
    (latest, run) =>
      run.ordinal < input.beforeOrdinal && !wakes.has(run.userMessageId)
        ? Math.max(latest, run.ordinal)
        : latest,
    0,
  );
  return input.stopItems.some((item) => {
    const source = input.runs.find((run) => run.id === item.runId);
    return source !== undefined && source.ordinal >= latestRequest;
  });
}

/**
 * One real prompt after a wake that stopped without an answer, never a chain: the prompt is not a
 * wake, so its own failure stays on the thread. The message id names the run, so a retry that
 * already exists is never sent again, even across a restart. A Stop, or a run that started since,
 * means the person moved on.
 */
export function wakeRetry(input: {
  readonly run: Pick<OrchestrationV2Run, "id" | "status">;
  readonly detail: string;
  readonly failure:
    | { readonly class: OrchestrationV2ProviderFailure["class"]; readonly code?: string | null }
    | null
    | undefined;
  readonly stoppedByUser: boolean;
  readonly hasLaterRun: boolean;
  readonly existingMessageIds: ReadonlySet<string>;
}): { readonly messageId: string; readonly text: string } | null {
  const { run, failure } = input;
  const messageId = wakeRetryMessageId(run.id);
  const stoppedShort =
    run.status === "interrupted" ||
    (run.status === "failed" &&
      (failure?.code === RUN_PRODUCED_NOTHING_CODE || failure?.class === "transport_error"));
  if (
    !stoppedShort ||
    input.stoppedByUser ||
    input.hasLaterRun ||
    input.existingMessageIds.has(messageId)
  )
    return null;
  return { messageId, text: wakePromptText(input.detail) };
}
