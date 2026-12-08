# Effect v4 API Quick Reference (`effect@4.0.0-rc.115`)

Always verify edge cases directly in `apps/server/node_modules/effect/AGENTS.md` and `apps/server/node_modules/effect/ai-docs/src/`. Remember to translate barrel imports in upstream examples to subpath namespace imports (`import * as Effect from "effect/Effect"`).

## Common Effect v3 / v4-Beta -> v4 RC.115 Differences

| Avoid (v3 or older v4 beta)                          | Use in this repo (`effect@4.0.0-rc.115`)                                                                               |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `import { Effect, Layer } from "effect"`             | `import * as Effect from "effect/Effect"`, `import * as Layer from "effect/Layer"`                                     |
| `Context.Tag` / `ServiceMap.Service`                 | `Context.Service<MyService, { ... }>()("t3/area/MyService")`                                                           |
| `Schema.TaggedErrorClass`                            | `Schema.TaggedError<MyError>()("MyError", { ... })`                                                                    |
| `Schema.Defect` (value)                              | `Schema.Defect()` (constructor call)                                                                                   |
| `Schema.Literal("a", "b")` for multi-literal union   | `Schema.Literals(["a", "b"])` (single literal still uses `Schema.Literal("a")`)                                        |
| `Schema.decodeUnknown` (v3 name)                     | `Schema.decodeUnknownEffect` / `Schema.decodeEffect`                                                                   |
| `Effect.catchAll`                                    | `Effect.catch` (or `Effect.orElseSucceed` for fallback values)                                                         |
| `Effect.catchTag("Foo", ...)`                        | `Effect.catchTags({ Foo: ... })` (workbench Macroscope convention)                                                     |
| `Effect.fork`                                        | `Effect.forkChild` / `Effect.forkScoped` / `Effect.forkDetach`                                                         |
| `@effect/platform` / `@effect/sql` separate packages | Core `effect/FileSystem`, `effect/Path`, `effect/unstable/http/*`, `effect/unstable/sql/*` + `@effect/platform-node/*` |
| `JSON.parse` / `JSON.stringify`                      | `Schema.fromJsonString(MySchema)` / `Schema.UnknownFromJsonString`                                                     |
| `err instanceof MyError`                             | `Schema.is(MyError)(err)`                                                                                              |

## Effect.fn and Tracing

Use `Effect.fn("ServiceName.method")` for service methods to get structured span names and call-site traces:

```ts
import * as Effect from "effect/Effect";

const loadItem = Effect.fn("ItemStore.loadItem")(function* (id: string) {
  yield* Effect.annotateCurrentSpan({ id });
  return yield* lookup(id);
});
```

Use `Effect.fnUntraced` only for hot internal helpers where span overhead is undesirable.

## Schema v4 Essentials

```ts
import * as Schema from "effect/Schema";

export const Status = Schema.Literals(["pending", "running", "done"]);

export const Payload = Schema.Struct({
  id: Schema.String,
  status: Status,
  note: Schema.optional(Schema.String),
});

const PayloadFromJson = Schema.fromJsonString(Payload);

// Inside Effect.gen / Effect.fn:
// const decoded = yield* Schema.decodeUnknownEffect(PayloadFromJson)(rawJson);
// const encoded = yield* Schema.encodeEffect(PayloadFromJson)(decoded);
```

- When input is already typed as the schema's `Encoded` type, prefer `Schema.decodeEffect` over `Schema.decodeUnknownEffect`.
- Use `Predicate` (`import * as Predicate from "effect/Predicate"`) for runtime type guards instead of hand-writing `isRecord` / `isString`.

## SQL (`effect/unstable/sql/SqlClient`)

```ts
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findById = Effect.fn("ItemStore.findById")(function* (id: string) {
    return yield* sql<{ readonly id: string; readonly name: string }>`
      SELECT id, name FROM items WHERE id = ${id}
    `;
  });

  return { findById };
});
```

Reference: `apps/server/node_modules/effect/ai-docs/src/40_sql/10_basics.ts`.

## Testing with `@effect/vitest`

Use `it.effect` (with `TestClock`), `it.live` (when real wall-clock or OS I/O is needed), and `it.layer(testLayer)` for shared service layers. Provide test layers only for external boundaries (filesystem, SQLite, clock, HTTP/advisor); test real domain logic directly.

```ts
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

describe("ExampleService", () => {
  it.effect("runs with virtual clock", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      assert.strictEqual(1 + 1, 2);
    }),
  );

  it.layer(Layer.empty)("shared layer suite", (it) => {
    it.effect("uses provided services", () =>
      Effect.gen(function* () {
        assert.isTrue(true);
      }),
    );
  });
});
```

References:

- `apps/server/node_modules/effect/ai-docs/src/09_testing/10_effect-tests.ts`
- `apps/server/node_modules/effect/ai-docs/src/09_testing/20_layer-tests.ts`
