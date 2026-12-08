import { assert, it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { ScheduledEmailCase, ScheduledTaskExecution } from "@t3tools/contracts";
import * as EmailPrecheck from "./EmailPrecheck.ts";

afterEach(() => vi.unstubAllGlobals());
const now = "2026-10-26T10:00:00.000Z";
const config = {
  endpoint: "https://inbox.example/precheck",
  scopes: ["studio", "agency", "personal"],
};
const empty: ScheduledTaskExecution = {
  messageId: null,
  checkedAt: null,
  checkpoint: null,
  outstanding: [],
  retryCount: 0,
  nextEligibleAt: null,
  reason: null,
};
const item = (
  id: string,
  state: ScheduledEmailCase["state"] = "actionable",
): ScheduledEmailCase => ({ id, scope: "personal", revision: "1", state, dueAt: null });
const respond = (cases: ReadonlyArray<ScheduledEmailCase>, overrides = {}) => {
  const fetch = vi.fn().mockImplementation(async () =>
    Response.json({
      complete: true,
      observedAt: now,
      checkpoint: "snapshot-1",
      scopes: config.scopes,
      cases,
      ...overrides,
    }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
};

it.effect("unchanged resolved mail stays quiet; new inbound revision is actionable", () =>
  Effect.gen(function* () {
    const service = yield* EmailPrecheck.EmailPrecheck;
    respond([item("a", "resolved")]);
    const first = yield* service.check(config, empty, now);
    const unchanged = yield* service.check(config, first.execution, now);
    assert.deepEqual(unchanged.batch, []);
    respond([{ ...item("a"), revision: "2" }]);
    assert.equal((yield* service.check(config, unchanged.execution, now)).batch[0]?.revision, "2");
  }).pipe(Effect.provide(EmailPrecheck.layer)),
);

it.effect("due followups trigger without new inbound, future followups do not", () =>
  Effect.gen(function* () {
    const service = yield* EmailPrecheck.EmailPrecheck;
    respond([
      { ...item("due", "waiting"), dueAt: now },
      { ...item("future", "waiting"), dueAt: "2026-10-27T10:00:00.000Z" },
    ]);
    const checked = yield* service.check(config, empty, now);
    assert.deepEqual(
      checked.batch.map((c) => c.id),
      ["due"],
    );
    assert.equal(checked.execution.outstanding.length, 2);
  }).pipe(Effect.provide(EmailPrecheck.layer)),
);

it.effect("partial ten-case batches retain all unresolved work across serialized checkpoints", () =>
  Effect.gen(function* () {
    const service = yield* EmailPrecheck.EmailPrecheck;
    const cases = Array.from({ length: 13 }, (_, i) => item(String(i)));
    const fetch = respond(cases);
    const first = yield* service.check(config, empty, now);
    assert.equal(first.batch.length, 10);
    assert.equal(first.execution.outstanding.length, 13);
    assert.equal(fetch.mock.calls[0]?.[1]?.method, "GET");
    respond(cases.slice(0, 4).map((c) => ({ ...c, state: "resolved" as const })));
    // @effect-diagnostics-next-line preferSchemaOverJson:off - predates the integration line; kept as is.
    const next = yield* service.check(config, JSON.parse(JSON.stringify(first.execution)), now);
    assert.equal(next.batch.length, 9);
    assert.deepEqual(
      next.batch.map((c) => c.id),
      cases.slice(4).map((c) => c.id),
    );
    respond([]);
    assert.equal((yield* service.check(config, next.execution, now)).batch.length, 9);
  }).pipe(Effect.provide(EmailPrecheck.layer)),
);

it.effect.each([
  ["missing scope", { scopes: ["studio"] }],
  ["partial response", { complete: false }],
  ["stale snapshot", { observedAt: "2026-10-25T10:00:00.000Z" }],
] as const)("fails closed for %s", ([_name, overrides]) =>
  Effect.gen(function* () {
    respond([], overrides);
    const service = yield* EmailPrecheck.EmailPrecheck;
    assert.isTrue(Result.isFailure(yield* Effect.result(service.check(config, empty, now))));
  }).pipe(Effect.provide(EmailPrecheck.layer)),
);

it.effect("source outages and quota are typed failures, never empty inboxes", () =>
  Effect.gen(function* () {
    const service = yield* EmailPrecheck.EmailPrecheck;
    for (const [status, reason] of [
      [503, "transient"],
      [401, "auth"],
      [429, "quota"],
    ] as const) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response("secret body", {
            status,
            headers: { "Retry-After": "3600" },
          }),
        ),
      );
      const result = yield* Effect.result(service.check(config, empty, now));
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.equal(result.failure.reason, reason);
        assert.isFalse(result.failure.message.includes("secret"));
        if (status === 429) assert.equal(result.failure.resetAt, "2026-10-26T11:00:00.000Z");
      }
    }
  }).pipe(Effect.provide(EmailPrecheck.layer)),
);
