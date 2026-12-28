/**
 * Normal-severity operational alerts delivered to Mission Control via the host's
 * `checkpoint-alert` (or `director-alert`) helper. Never used for phone pushes.
 *
 * Host path resolution order:
 *   1. `CODEWRENCH_OPS_ALERT_CMD` environment variable (when set)
 *   2. `/usr/local/bin/checkpoint-alert`
 *   3. `/usr/local/bin/director-alert`
 *
 * Delivery is always best-effort: failures or missing helpers are logged and
 * never reject the caller. Any failed attempt (timeout, non-zero exit, or
 * failed start) is backed off for 30 minutes and allowed at most one retry,
 * after which `send` returns `"given_up"` so callers can settle clear state
 * without looping every poll. A given-up key may be tried again after 6 hours, so
 * an outage of the alert service never silences an alert until restart.
 */
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ProcessRunner } from "../processRunner.ts";

export interface OpsAlertMessage {
  readonly title: string;
  readonly body: string;
  readonly severity?: "normal";
  /**
   * Stable dedupe key for failure backoff. Defaults to `title`.
   * Callers that send distinct alerts should supply a stable incident key.
   */
  readonly key?: string;
}

export type OpsAlertDelivery = "sent" | "retry" | "given_up";

export interface OpsAlertShape {
  /**
   * Deliver an operational alert.
   * - `"sent"`: command exited 0.
   * - `"retry"`: delivery failed or is currently backed off; one retry remains later.
   * - `"given_up"`: retries are exhausted (or no alert command is configured); stop retrying.
   */
  readonly send: (alert: OpsAlertMessage) => Effect.Effect<OpsAlertDelivery>;
}

export class OpsAlert extends Context.Service<OpsAlert, OpsAlertShape>()("t3/director/OpsAlert") {}

const DEFAULT_CANDIDATES = [
  "/usr/local/bin/checkpoint-alert",
  "/usr/local/bin/director-alert",
] as const;

/**
 * Telegram/webhook delivery through `checkpoint-alert` can take ~20–30s when
 * network or bridge retries occur; 40s avoids premature timeouts that would
 * cause duplicate retries.
 */
const COMMAND_TIMEOUT = "40 seconds" as const;

/** Backoff after a failed delivery before allowing the single retry. */
const FAILURE_RETRY_BACKOFF_MS = 30 * 60_000;
/** How long a given-up key stays quiet before it may be tried again. */
const GIVEN_UP_RESET_MS = 6 * 60 * 60_000;
const MAX_FAILURE_ENTRIES = 256;

interface FailureRecord {
  readonly attempts: number;
  readonly retryAt: number | null;
  readonly failedAt: number;
}

export const layer = Layer.effect(
  OpsAlert,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const processRunner = yield* ProcessRunner;
    let loggedMissing = false;
    const failures = new Map<string, FailureRecord>();

    const resolveCommand = Effect.gen(function* () {
      const override = process.env.CODEWRENCH_OPS_ALERT_CMD?.trim();
      if (override) return override;
      for (const candidate of DEFAULT_CANDIDATES) {
        const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
        if (exists) return candidate;
      }
      return null;
    });

    const recordFailure = (
      key: string,
      previous: FailureRecord | undefined,
      nowMs: number,
    ): FailureRecord => {
      const attempts = (previous?.attempts ?? 0) + 1;
      // Allow at most one retry after a long backoff; after the second failure give up.
      const retryAt = attempts === 1 ? nowMs + FAILURE_RETRY_BACKOFF_MS : null;
      if (failures.size >= MAX_FAILURE_ENTRIES && !failures.has(key)) {
        const oldest = failures.keys().next().value;
        if (oldest !== undefined) failures.delete(oldest);
      }
      const next: FailureRecord = { attempts, retryAt, failedAt: nowMs };
      failures.set(key, next);
      return next;
    };

    const send = (alert: OpsAlertMessage): Effect.Effect<OpsAlertDelivery> =>
      Effect.gen(function* () {
        const key = alert.key ?? alert.title;
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        let priorFailure = failures.get(key);
        if (
          priorFailure !== undefined &&
          priorFailure.retryAt === null &&
          nowMs - priorFailure.failedAt >= GIVEN_UP_RESET_MS
        ) {
          failures.delete(key);
          priorFailure = undefined;
        }
        if (priorFailure !== undefined) {
          if (priorFailure.retryAt === null) {
            return "given_up" as const;
          }
          if (nowMs < priorFailure.retryAt) {
            return "retry" as const;
          }
        }

        const resolved = yield* resolveCommand;
        if (resolved === null) {
          if (!loggedMissing) {
            loggedMissing = true;
            yield* Effect.logInfo("director.ops_alert.unconfigured", {
              tried: DEFAULT_CANDIDATES,
            });
          }
          return "given_up" as const;
        }
        const severity = alert.severity ?? "normal";
        const result = yield* processRunner
          .run({
            command: resolved,
            args: [alert.title, alert.body, severity],
            timeout: COMMAND_TIMEOUT,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("director.ops_alert.spawn_failed", {
                command: resolved,
                title: alert.title,
                error: String(error),
              }).pipe(Effect.as(null)),
            ),
          );
        if (result === null) {
          const next = recordFailure(key, priorFailure, nowMs);
          return next.retryAt === null ? ("given_up" as const) : ("retry" as const);
        }
        if (result.timedOut) {
          const next = recordFailure(key, priorFailure, nowMs);
          yield* Effect.logWarning("director.ops_alert.timeout", {
            command: resolved,
            title: alert.title,
            key,
            attempts: next.attempts,
            nextRetryAt:
              next.retryAt !== null ? DateTime.formatIso(DateTime.makeUnsafe(next.retryAt)) : null,
          });
          return next.retryAt === null ? ("given_up" as const) : ("retry" as const);
        }
        if (result.code !== 0) {
          const next = recordFailure(key, priorFailure, nowMs);
          yield* Effect.logWarning("director.ops_alert.failed", {
            command: resolved,
            title: alert.title,
            key,
            code: result.code,
            stderr: result.stderr.trim().slice(0, 300),
            attempts: next.attempts,
            nextRetryAt:
              next.retryAt !== null ? DateTime.formatIso(DateTime.makeUnsafe(next.retryAt)) : null,
          });
          return next.retryAt === null ? ("given_up" as const) : ("retry" as const);
        }
        failures.delete(key);
        return "sent" as const;
      });

    return { send } satisfies OpsAlertShape;
  }),
);
