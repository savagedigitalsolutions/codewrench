/**
 * What a thread is waiting on, as one short line for a sidebar row or a work card, or null when
 * it is not waiting on anything worth saying. One function so every surface uses the same words.
 */

export interface ThreadWaitingOnInput {
  readonly hasPendingApprovals?: boolean | undefined;
  readonly hasPendingUserInput?: boolean | undefined;
  readonly runtime?: {
    readonly status?: string | undefined;
    readonly lastError?: string | null | undefined;
    readonly lastErrorClass?: string | null | undefined;
    readonly usageLimitResetAt?: string | null | undefined;
    /** Why the run is held before it starts: the cap on runs at once, or host memory. */
    readonly holdReason?: string | null | undefined;
  } | null;
  readonly limitRecovery?: {
    readonly resetAt: string;
    readonly autoResume: boolean;
  } | null;
  readonly settledOverride?: string | null | undefined;
  /** The provider's failure code, where the caller has it. Thread shells carry only the class. */
  readonly lastErrorCode?: string | null | undefined;
  /** The Director is holding this work until one of its slots frees up. */
  readonly waitingForSlot?: boolean | undefined;
}

export interface ThreadWaitingOnOptions {
  readonly locale?: string;
  readonly timeZone?: string;
  readonly nowMs?: number;
}

/** Failure codes that mean the provider account has to be signed in again. */
const SIGN_IN_CODES = new Set([
  "claude_access_denied",
  "authentication_failed",
  "unauthorized",
  "invalid_api_key",
  "401",
  "api_error_401",
]);
const SIGN_IN_TEXT =
  /\b(?:claude_access_denied|authentication[_ ]failed|unauthorized|invalid[_ ]api[_ ]key|api_error_401)\b/i;

/** "5:00 PM" for a time later today, "Tue 5:00 PM" otherwise; null once it has passed. */
function resetClock(resetAt: string, options: ThreadWaitingOnOptions): string | null {
  const resetMs = Date.parse(resetAt);
  if (Number.isNaN(resetMs)) return null;
  const nowMs = options.nowMs;
  if (nowMs !== undefined && resetMs <= nowMs) return null;
  const zone = options.timeZone === undefined ? {} : { timeZone: options.timeZone };
  const time = new Intl.DateTimeFormat(options.locale, {
    ...zone,
    hour: "numeric",
    minute: "2-digit",
  }).format(resetMs);
  const day = new Intl.DateTimeFormat(options.locale, { ...zone, dateStyle: "short" });
  // Without a clock the weekday is always shown, which is never wrong.
  if (nowMs !== undefined && day.format(resetMs) === day.format(nowMs)) return time;
  const weekday = new Intl.DateTimeFormat(options.locale, { ...zone, weekday: "short" });
  return `${weekday.format(resetMs)} ${time}`;
}

function signInExpired(input: ThreadWaitingOnInput): boolean {
  const code = input.lastErrorCode?.trim().toLowerCase();
  if (code) return SIGN_IN_CODES.has(code);
  // No code on a thread shell: the class, or the code quoted in the error text, stands in.
  return (
    input.runtime?.lastErrorClass === "permission_error" ||
    SIGN_IN_TEXT.test(input.runtime?.lastError ?? "")
  );
}

export function threadWaitingOn(
  input: ThreadWaitingOnInput,
  options: ThreadWaitingOnOptions = {},
): string | null {
  if (input.hasPendingApprovals) return "Waiting for your OK";
  if (input.hasPendingUserInput) return "Waiting for your answer";
  // The server's own words, with the numbers: "Waiting for a free slot (12 running)".
  if (input.runtime?.status === "starting" && input.runtime.holdReason)
    return input.runtime.holdReason;
  if (input.waitingForSlot) return "Waiting for a free slot";
  // A thread the owner settled is put away; its old failure is not waiting on anyone.
  if (input.runtime?.status !== "failed" || input.settledOverride === "settled") return null;
  if (input.runtime.lastErrorClass === "usage_limit") {
    const resetAt = input.limitRecovery?.resetAt ?? input.runtime.usageLimitResetAt;
    const clock = resetAt ? resetClock(resetAt, options) : null;
    if (input.limitRecovery?.autoResume)
      return clock === null
        ? "Stopped: usage limit, resumes on its own"
        : `Stopped: usage limit, resumes on its own ${clock}`;
    return clock === null ? "Stopped: usage limit" : `Stopped: usage limit, back ${clock}`;
  }
  if (signInExpired(input)) return "Stopped: sign-in expired";
  return "Stopped: provider error";
}
