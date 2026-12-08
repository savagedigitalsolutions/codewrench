import {
  ScheduledEmailCase,
  type ScheduledEmailPrecheck,
  type ScheduledTaskExecution,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const Snapshot = Schema.Struct({
  complete: Schema.Literal(true),
  observedAt: Schema.String,
  checkpoint: Schema.String,
  scopes: Schema.Array(Schema.String),
  cases: Schema.Array(ScheduledEmailCase),
});

const decodeSnapshot = Schema.decodeUnknownEffect(Snapshot);

export class PrecheckError extends Schema.TaggedError<PrecheckError>()("PrecheckError", {
  reason: Schema.Literals(["auth", "quota", "transient", "invalid", "uncertain"]),
  resetAt: Schema.optional(Schema.String),
}) {
  override get message() {
    return `Email precheck unavailable: ${this.reason}. No empty result was inferred.`;
  }
}

export class EmailPrecheck extends Context.Service<
  EmailPrecheck,
  {
    readonly check: (
      config: ScheduledEmailPrecheck,
      previous: ScheduledTaskExecution,
      now: string,
    ) => Effect.Effect<
      {
        execution: ScheduledTaskExecution;
        batch: ReadonlyArray<typeof ScheduledEmailCase.Type>;
      },
      PrecheckError
    >;
  }
>()("t3/scheduledTasks/EmailPrecheck") {}

const make = Effect.sync(() => {
  return EmailPrecheck.of({
    check: Effect.fn("EmailPrecheck.check")(function* (config, previous, now) {
      const url = yield* Effect.try({
        try: () => new URL(config.endpoint),
        catch: () => new PrecheckError({ reason: "invalid" }),
      });
      if (
        (url.protocol !== "https:" &&
          !(
            url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
          )) ||
        url.username ||
        url.password
      )
        return yield* new PrecheckError({ reason: "invalid" });
      const token = config.bearerTokenEnv ? process.env[config.bearerTokenEnv] : undefined;
      if (config.bearerTokenEnv && !token) return yield* new PrecheckError({ reason: "auth" });
      // No prompt commands, redirects, writes, or credential-bearing error bodies.
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          // @effect-diagnostics-next-line globalFetchInEffect:off - predates the integration line; kept as is.
          fetch(url, {
            method: "GET",
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            headers: token ? { Authorization: `Bearer ${token}` } : {},
          }),
        catch: () => new PrecheckError({ reason: "transient" }),
      });
      if (!response.ok) {
        const retryAfter = response.headers.get("retry-after");
        const reset =
          retryAfter === null
            ? NaN
            : /^\d+$/.test(retryAfter)
              ? Date.parse(now) + Number(retryAfter) * 1000
              : Date.parse(retryAfter);
        return yield* new PrecheckError({
          reason:
            response.status === 401 || response.status === 403
              ? "auth"
              : response.status === 429
                ? "quota"
                : response.status >= 500
                  ? "transient"
                  : "invalid",
          ...(Number.isFinite(reset) && reset > Date.parse(now)
            ? // @effect-diagnostics-next-line globalDateInEffect:off - predates the integration line; kept as is.
              { resetAt: new Date(reset).toISOString() }
            : {}),
        });
      }
      const raw = yield* Effect.tryPromise({
        try: () => response.json(),
        catch: () => new PrecheckError({ reason: "invalid" }),
      });
      const snapshot = yield* decodeSnapshot(raw).pipe(
        Effect.mapError(() => new PrecheckError({ reason: "invalid" })),
      );
      const age = Date.parse(now) - Date.parse(snapshot.observedAt);
      if (
        !Number.isFinite(age) ||
        age < -60_000 ||
        age > 300_000 ||
        config.scopes.some((scope) => !snapshot.scopes.includes(scope))
      ) {
        return yield* new PrecheckError({ reason: "invalid" });
      }
      const key = (entry: typeof ScheduledEmailCase.Type) =>
        JSON.stringify([entry.scope, entry.id]);
      const cases = new Map(previous.outstanding.map((entry) => [key(entry), entry]));
      const seen = new Set<string>();
      for (const entry of snapshot.cases) {
        if (
          !config.scopes.includes(entry.scope) ||
          seen.has(key(entry)) ||
          (entry.dueAt !== null && !Number.isFinite(Date.parse(entry.dueAt)))
        ) {
          return yield* new PrecheckError({ reason: "invalid" });
        }
        seen.add(key(entry));
        // Only an authoritative explicit resolution clears outstanding work.
        // Omission, a provider turn completing, or a ten-case batch does not.
        if (entry.state === "resolved") cases.delete(key(entry));
        else cases.set(key(entry), entry);
      }
      const outstanding = [...cases.values()];
      const uncertain = outstanding.some((entry) => entry.state === "uncertain");
      const batch = outstanding
        .filter(
          (entry) =>
            entry.state === "actionable" ||
            (entry.dueAt !== null && Date.parse(entry.dueAt) <= Date.parse(now)),
        )
        .slice(0, 10);
      return {
        execution: {
          ...previous,
          checkedAt: now,
          checkpoint: snapshot.checkpoint,
          outstanding,
          reason: uncertain
            ? "Uncertain external action. Reconcile source receipts before resuming."
            : null,
          nextEligibleAt: null,
          retryCount: 0,
        },
        batch: uncertain ? [] : batch,
      };
    }),
  });
});

export const layer = Layer.effect(EmailPrecheck, make);
