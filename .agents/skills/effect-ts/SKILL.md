---
name: effect-ts
description: Write, review, and refactor Effect v4 TypeScript in this repository (effect@4.0.0-rc.115, @effect/tsgo, @effect/vitest) following workbench's service conventions, subpath namespace imports, Schema.TaggedError error modeling, Layer composition, and @effect/tsgo compiler rules. Use when adding or modifying Effect services, layers, schemas, SQL/HTTP/platform code, RPC handlers, or Effect tests in apps/server, packages/contracts, packages/shared, or infra.
---

# Effect-TS (v4 in workbench)

This repository runs **Effect v4 (`4.0.0-rc.115` via `pnpm-workspace.yaml` catalog)** with **`@effect/tsgo`** (`@effect/language-service`) enforcing strict rules at typecheck time, plus the Macroscope **Effect Service Conventions** review check.

## Source-First Lookup (Always Prefer Local Installed Docs)

Never guess Effect v4 APIs from memory or Effect v3 habits. Check the exact installed sources in this checkout first:

1. **Repo service conventions** (authoritative for `apps/server`, `packages/*`, `infra/*`):
   - `docs/internals/effect-services.md`
   - `.macroscope/check-run-agents/effect-service-conventions.md`
2. **Installed Effect v4 docs & runnable examples** (pinned to the exact `effect` version in `pnpm-workspace.yaml`):
   - `apps/server/node_modules/effect/AGENTS.md`
   - `apps/server/node_modules/effect/ai-docs/src/` (topics: `01_effect`, `03_stream`, `04_integration`, `05_batching`, `06_schedule`, `07_datetime`, `08_observability`, `09_testing`, `10_predicate`, `40_sql`, `50_http-client`, `51_http-server`, `60_child-process`, `70_cli`, `71_ai`, `80_cluster`)
   - `apps/server/node_modules/effect/dist/` or `src/` type declarations when checking exact signatures
   - `.repos/effect-smol/LLMS.md` (when vendored via `vpr sync:repos`; never edit or import from `.repos/`)
3. **Reference service modules in this repo**:
   - `apps/server/src/workspace/WorkspacePaths.ts`
   - `apps/server/src/project/T3ProjectFileLoader.ts`
4. **Effect v4 API & v3-to-v4 quick reference**:
   - Read [references/v4-apis.md](references/v4-apis.md) for Schema v4, SQL, `@effect/vitest`, and v3-to-v4 API differences.

## Mandatory Compiler & Lint Rules (`tsconfig.base.json`)

The following `@effect/language-service` checks are **hard errors** during `pnpm typecheck` / `vp check`:

- **Subpath namespace imports only** (`importFromBarrel: "error"`):
  - Always write `import * as Effect from "effect/Effect"`, `import * as Context from "effect/Context"`, `import * as Layer from "effect/Layer"`, `import * as Schema from "effect/Schema"`, `import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"`.
  - Never import from the bare `"effect"` or `"@effect/platform-node"` barrels (even though `node_modules/effect/AGENTS.md` uses barrel imports in generic snippets).
- **Relative imports need `.ts` extensions** (`allowImportingTsExtensions: true`, `verbatimModuleSyntax: true`, `erasableSyntaxOnly: true`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`).
- **No `JSON.parse` / `JSON.stringify`** (`preferSchemaOverJson: "error"`):
  - Use `Schema.UnknownFromJsonString`, `Schema.fromJsonString(MySchema)`, or `Schema.toCodecJson(MySchema)`.
  - In tests, prefer `Schema.fromJsonString` or plain JSON string literals for static fixtures.
- **No `*Sync` Schema decoders inside Effects** (`schemaSyncInEffect: "error"`):
  - Inside `Effect.gen` / `Effect.fn`, use `Schema.decodeEffect` / `Schema.decodeUnknownEffect` / `Schema.encodeEffect` instead of `decodeSync` / `decodeUnknownSync`.
- **No `instanceof` on Schema classes** (`instanceOfSchema: "error"`):
  - Use `Schema.is(MyError)` (and export predicates directly as `export const isFoo = Schema.is(Foo)` without wrapping in a function).
- **No `any` / `unknown` / global `Error` in Effect error channels** (`anyUnknownInErrorContext`, `globalErrorInEffectCatch`, `globalErrorInEffectFailure`, `unknownInEffectCatch`):
  - Use `Schema.TaggedError` classes and wrap underlying failures in `cause: Schema.Defect()`.
- **No ambient globals in Effect code** (`globalDate`, `globalConsole`, `globalRandom`, `globalTimers`, `globalFetch`, `cryptoRandomUUID`, `nodeBuiltinImport` = `"error"`):
  - Use `Clock` / `DateTime`, `Effect.log*`, `Random`, `Effect.sleep` / `Schedule`, `HttpClient`, `FileSystem.FileSystem`, and `Path.Path`.
- **No leaking requirements & no missing dependencies** (`leakingRequirements: "error"`, `missingEffectServiceDependency: "error"`):
  - Acquire dependencies inside `make` via `yield* Foo.Foo` so service method return types do not leak `Foo` in `R`.
- **Deterministic keys** (`deterministicKeys: "error"`):
  - Give every `Context.Service` and `Schema.TaggedError` a stable string identifier (for services: `"t3/<area>/<Name>"`).
- **No unused exports**: `pnpm knip:check` fails CI on unused exports. Keep `make` and internal helpers non-exported unless another module imports them.

## Canonical Service Module Shape

Order every service module as: imports -> errors and schemas -> `Context.Service` tag (interface inline) -> `make` -> `layer`.

```ts
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class ExampleReadError extends Schema.TaggedError<ExampleReadError>()("ExampleReadError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read example file: ${this.path}`;
  }
}

export class ExampleService extends Context.Service<
  ExampleService,
  {
    readonly read: (input: { readonly path: string }) => Effect.Effect<string, ExampleReadError>;
  }
>()("t3/example/ExampleService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  const read = Effect.fn("ExampleService.read")(function* (input: { readonly path: string }) {
    return yield* fs
      .readFileString(input.path)
      .pipe(Effect.mapError((cause) => new ExampleReadError({ path: input.path, cause })));
  });

  return ExampleService.of({ read });
});

export const layer = Layer.effect(ExampleService, make);
```

Key rules enforced by `docs/internals/effect-services.md` and Macroscope:

- **Namespace service imports**: Consumers import `import * as ExampleService from "./ExampleService.ts"` and use `yield* ExampleService.ExampleService` and `ExampleService.layer` (never `import { layer as exampleLayer }`).
- **Inline interface**: Define the service interface directly in `Context.Service<Foo, { ... }>()`. Do not create a separate `FooShape` interface; refer to the inferred type as `Foo["Service"]`.
- **Matching Layer constructor**: Use `Layer.effect`, `Layer.scoped`, or `Layer.succeed` as appropriate. Do not write `make = Effect.succeed(...)` just to use `Layer.effect`.
- **Thin transports**: WebSocket RPC handlers (`apps/server/src/ws.ts`), HTTP routes, and MCP tool handlers only decode input, call one service method, and map errors. Domain logic, filesystem/git/process/DB work, retries, and rollback belong in the domain's service.
- **Runtime boundaries**: `ManagedRuntime.make`, `Effect.runPromise`, and `Effect.runPromiseExit` belong only at framework/process boundaries (CLI, React, HTTP/native bridges), never inside domain services or repositories.
- **WebSocket RPC budget**: `WsRpcGroup` in `packages/contracts/src/rpc.ts` is near TypeScript's type-depth limit. Prefer adding an action to an existing RPC or adding an HTTP route rather than adding a brand-new RPC or huge discriminated-union payload.

## Error Handling Rules

- Define service failures with `Schema.TaggedError<MyError>()("MyError", { ... })`.
- Derive `override get message()` from structured attributes only — never from `this.cause`, `cause.message`, or stringified defects. Keep attributes safe and bounded (no raw secrets, signed URLs, credentials, or raw wire dumps).
- Keep the immediate underlying failure as `cause: Schema.Defect()` when wrapping a failure; omit `cause` for pure domain/validation errors.
- Catch statically known tagged errors with `Effect.catchTags({ MyError: ... })` even for a single tag (repo convention over `Effect.catchTag`). Use `Effect.catch` for handling the entire error channel, `Effect.orElseSucceed` when returning a fallback value, and `Effect.catchIf` for structural predicates (such as platform error codes).
- Yieldable errors (`Schema.TaggedError`) can be yielded directly (`return yield* new MyError(...)`) or failed via `Effect.fail`.

## Verification Commands

Always run typecheck, lint, formatting, knip, and targeted tests after editing Effect code:

```bash
pnpm --filter t3 run typecheck
vp lint --report-unused-disable-directives <changed-files>
vp fmt --check <changed-files>
pnpm knip:check
TMPDIR=/tmp pnpm --filter t3 exec vp test run <test-file>
```
