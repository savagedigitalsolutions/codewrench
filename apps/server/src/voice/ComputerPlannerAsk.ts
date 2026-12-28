import type { PlannerAction } from "./ComputerPlannerActions.ts";
import type { PlannerPrompt } from "./ComputerPlannerPrompt.ts";

/**
 * What the step loop sees of the planner's model: a screen's prompt goes in, two answers come out.
 * Only the shapes are here, so the loop can be built and tested without the client behind them.
 */

/** Why there is no answer. None of these carries any text of the prompt, the reply or an error. */
export type PlanningUnavailableReason =
  /** Planning, or voice control of the computer itself, is off in the settings. Nothing was sent. */
  | "switched_off"
  /** No key is set on the server. Nothing was sent. */
  | "no_key"
  /** The key was removed or replaced while this was being asked. The next step uses the new one. */
  | "key_changed"
  /** This voice call has used up its requests. Nothing was sent. */
  | "call_limit"
  /** This month's requests are used up. Nothing was sent. */
  | "month_limit"
  /** The month's count can't be read or kept, so nothing is sent. */
  | "count_unavailable"
  /** The prompt is too large to send, or the reply too large to read. */
  | "too_large"
  | "key_refused"
  | "credit_used_up"
  | "rate_limited"
  /** The service would not take the request as it stands. Asking again will not help. */
  | "request_refused"
  /** The service failed or is overloaded. */
  | "service_error"
  /** No connection could be made. */
  | "unreachable"
  /** The connection was lost, and once more after asking again. */
  | "disconnected"
  /** No answer in time, or nothing was sent because the settings, key or count took as long. */
  | "timeout"
  /** The model declined to answer. */
  | "model_refused"
  /** The reply is not one whole action. The other answer may still be good. */
  | "bad_reply"
  /** The signal, `cancel` or `close` ended it. */
  | "cancelled";

export type PlannerReply =
  /** Not checked yet: it goes through name matching, `decideStepOnOne` and the action check. */
  | { readonly ok: true; readonly action: PlannerAction }
  | { readonly ok: false; readonly reason: PlanningUnavailableReason };

/**
 * Two answers to one prompt, asked for at the same moment. Neither promise ever rejects, and one
 * that nobody waits for does no harm.
 */
export interface PlannerReplies {
  /** The answer to act on. It never waits for the other one. */
  readonly first: Promise<PlannerReply>;
  /** Only for the tie-break, when `decideStepOnOne` says "needs_second". */
  readonly second: Promise<PlannerReply>;
  /** Drops whatever is still running. Call it as soon as the step is decided. */
  readonly cancel: () => void;
}

export interface PlannerAskInput {
  /** The step's number within the command, for the log. */
  readonly step: number;
  /** From `buildPlannerPrompt`, with its standard options. */
  readonly prompt: PlannerPrompt;
}

/** One voice call's line to the model. It counts the call's requests and keeps a connection open. */
export interface PlannerLine {
  /** Aborting `signal` is Stop: both requests are cancelled and both answers read "cancelled". */
  readonly ask: (input: PlannerAskInput, signal: AbortSignal) => PlannerReplies;
  /** The call has ended. Cancels what is running and closes the connection. */
  readonly close: () => void;
}

/** Open one line when a voice call starts and close it when the call ends. */
export type OpenPlannerLine = () => PlannerLine;
