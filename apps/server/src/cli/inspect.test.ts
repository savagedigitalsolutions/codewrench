// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises the filesystem boundary.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type DirectorEvent,
  DirectorItemId,
  OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/unstable/cli";
import { FetchHttpClient } from "effect/unstable/http";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";

const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Any));

const ORIGIN = "http://127.0.0.1:47999";
const at = DateTime.makeUnsafe("2026-12-18T12:00:00.000Z");
const projectId = ProjectId.make("project-shop");

const thread = (
  id: string,
  title: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  id: ThreadId.make(id),
  projectId,
  title,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  branch: null,
  worktreePath: null,
  lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: null,
  latestRunCompletedAt: null,
  activeRunId: null,
  status: "idle",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: at,
  hasActionableProposedPlan: false,
  itemCount: 1,
  visibleItemCount: 1,
  createdAt: at,
  updatedAt: at,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  pinnedAt: null,
  deletedAt: null,
  ...overrides,
});

const checkout = thread("thread-checkout", "Checkout Rework", {
  status: "running",
  activeRunId: RunId.make("run-1"),
  branch: "feat/checkout",
  worktreePath: "/work/trees/checkout",
});
const docs = thread("thread-docs", "Docs Pass", {
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("request-1"),
    kind: "user_input",
    createdAt: at,
  },
});
const links = thread("thread-links", "Docs Links");

const shell = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellSnapshot))({
  schemaVersion: 1,
  snapshotSequence: 1,
  threads: [checkout, docs, links],
  archivedThreads: [],
  projects: [
    {
      id: projectId,
      title: "Sample Shop",
      workspaceRoot: "/work/shop",
      defaultModelSelection: null,
      scripts: [],
      createdAt: DateTime.formatIso(at),
      updatedAt: DateTime.formatIso(at),
    },
  ],
});

const event = (
  sequence: number,
  kind: string,
  summary: string,
  detail: Record<string, string> | null = null,
): DirectorEvent => ({
  sequence,
  at: DateTime.formatIso(at),
  kind,
  actor: "kernel",
  itemId: DirectorItemId.make("item-1"),
  initiativeId: null,
  laneAgentId: null,
  summary,
  detail: detail && JSON.stringify(detail),
});

type Reply = { readonly status?: number; readonly body: unknown };

const descriptor: Reply = {
  body: {
    environmentId: "inspect-test-environment",
    label: "inspect-test",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.1",
    capabilities: { repositoryIdentity: true },
  },
};

const replies: Record<string, (url: URL) => Reply> = {
  "/.well-known/t3/environment": () => descriptor,
  "/api/orchestration/shell": () => ({ body: shell }),
  "/api/director/board": () => ({
    body: makeBoard({
      items: [
        makeItem({
          id: DirectorItemId.make("item-1"),
          title: "Ship the Checkout Fix",
          state: "needs_owner",
          question: "Is the fix done?",
          questionKind: "confirm_done",
        }),
        makeItem({ id: DirectorItemId.make("item-2"), title: "Queued Work", state: "queued" }),
      ],
    }),
  }),
  "/api/director/events": (url) => ({
    body: {
      events:
        url.searchParams.get("kindPrefix") === "item."
          ? [
              event(5, "item.complete", "Evidence verified"),
              event(4, "item.requeue", "Evidence failed", { reason: "evidence_failed" }),
              event(2, "item.created", "Created"),
            ]
          : [event(3, "planner.requested", "Could not check", { reason: "evidence_blocked" })],
      nextBeforeSequence: null,
    },
  }),
  "/api/review/threads/thread-checkout/changes": () => ({
    body: {
      cwd: "/work/trees/checkout",
      generatedAt: DateTime.formatIso(at),
      sources: [
        {
          id: "working-tree",
          kind: "working-tree",
          title: "Dirty worktree",
          baseRef: "HEAD",
          headRef: null,
          diff: "diff --git a/a.txt b/a.txt\n+checkout change\n",
          diffHash: "hash",
          truncated: false,
          files: [{ path: "a.txt", previousPath: null, additions: 1, deletions: 0 }],
        },
      ],
    },
  }),
};

/** A home whose server is "running": answers come from `replies`, without opening a socket. */
const makeHome = Effect.fn("test.makeHome")(function* (
  overrides: typeof replies = {},
  options: { readonly webPage?: boolean } = {},
) {
  const baseDir = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codewrench-inspect-"))),
    (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
  );
  const { dbPath, environmentIdPath, serverRuntimeStatePath } =
    yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  const requests: Array<{
    readonly path: string;
    readonly method: string;
    readonly token: string;
  }> = [];
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      requests.push({
        path: url.pathname,
        method: request.method,
        token: (request.headers.get("authorization") ?? "").replace("Bearer ", ""),
      });
    }
    if (url.pathname.startsWith("/api/") && options.webPage) {
      return Promise.resolve(
        new Response("<!doctype html>", { headers: { "content-type": "text/html" } }),
      );
    }
    const reply = (overrides[url.pathname] ?? replies[url.pathname])?.(url);
    return Promise.resolve(
      reply === undefined
        ? new Response(null, { status: 404 })
        : Response.json(reply.body, { status: reply.status ?? 200 }),
    );
  }) as typeof globalThis.fetch;

  const run = (...args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      // The console keeps every earlier run's output.
      const logged = (yield* TestConsole.logLines).length;
      const errored = (yield* TestConsole.errorLines).length;
      const result = yield* Command.runWith(cli, { version: "0.0.0" })([
        ...args,
        "--base-dir",
        baseDir,
      ]).pipe(Effect.result);
      const text = (lines: ReadonlyArray<unknown>) => lines.map(String).join("\n");
      return {
        ok: Result.isSuccess(result),
        stdout: text((yield* TestConsole.logLines).slice(logged)),
        stderr: text((yield* TestConsole.errorLines).slice(errored)),
      };
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer, TestConsole.layer)),
    );

  const query = <A extends object>(statement: string, readonly = true) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql.unsafe<A>(statement);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly })));

  // Creates and migrates the database, as the server does on start.
  yield* run("auth", "session", "list");
  NodeFS.writeFileSync(environmentIdPath, "inspect-test-environment\n");
  return {
    baseDir,
    dbPath,
    environmentIdPath,
    requests,
    run,
    query,
    start: makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: Number(new URL(ORIGIN).port),
    }).pipe(
      Effect.flatMap((state) => persistServerRuntimeState({ path: serverRuntimeStatePath, state })),
    ),
  };
});

const startedHome = (overrides?: typeof replies, options?: { readonly webPage?: boolean }) =>
  makeHome(overrides, options).pipe(Effect.tap((home) => home.start));

const unmigrated = "SELECT MAX(migration_id) AS latest FROM effect_sql_migrations";

describe("codewrench inspection commands", () => {
  it.effect("reports active work and decisions with a read-only session it revokes", () =>
    Effect.gen(function* () {
      const home = yield* startedHome();
      const json = yield* home.run("status", "--json");
      const status = parseJson(json.stdout);
      assert.deepStrictEqual(Object.keys(status), ["server", "agents", "decisions"]);
      assert.deepStrictEqual(status.server, {
        label: "inspect-test",
        environmentId: "inspect-test-environment",
        origin: ORIGIN,
      });
      assert.deepStrictEqual(
        status.agents.map((agent: Record<string, unknown>) => [
          agent["threadId"],
          agent["state"],
          agent["waitingFor"],
        ]),
        [
          ["thread-checkout", "running", null],
          ["thread-docs", "waiting", "answer (user input)"],
        ],
      );
      assert.deepStrictEqual(
        status.decisions.map((decision: Record<string, unknown>) => [
          decision["source"],
          decision["id"],
          decision["question"],
        ]),
        [
          ["thread", "request-1", null],
          ["director", "item-1", "Is the fix done?"],
        ],
      );

      const readable = yield* home.run("status");
      assert.include(readable.stdout, "Active Work: 1 running, 1 waiting");
      assert.include(readable.stdout, "Pending Decisions: 2");
      assert.notInclude(readable.stdout, "Queued Work");

      assert.isAbove(home.requests.length, 0);
      for (const request of home.requests) {
        assert.strictEqual(request.method, "GET");
        assert.isAbove(request.token.length, 0);
        assert.notInclude(json.stdout + json.stderr, request.token);
        assert.notInclude(readable.stdout + readable.stderr, request.token);
      }
      assert.deepStrictEqual(
        (yield* home.query<{ scopes: string; revoked: number }>(
          "SELECT scopes, revoked_at IS NOT NULL AS revoked FROM auth_sessions",
        )).map((row) => ({ ...row })),
        [
          { scopes: '["orchestration:read"]', revoked: 1 },
          { scopes: '["orchestration:read"]', revoked: 1 },
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("lists agents, worktrees and evidence in their documented JSON shapes", () =>
    Effect.gen(function* () {
      const home = yield* startedHome();
      assert.deepStrictEqual(
        parseJson((yield* home.run("agents", "list", "--json")).stdout).agents[0],
        {
          threadId: "thread-checkout",
          title: "Checkout Rework",
          project: "Sample Shop",
          provider: "codex",
          model: "gpt-5.4",
          state: "running",
          waitingFor: null,
          worktreePath: "/work/trees/checkout",
          updatedAt: "2026-12-18T12:00:00.000Z",
        },
      );
      assert.deepStrictEqual(parseJson((yield* home.run("worktree", "list", "--json")).stdout), {
        worktrees: [
          {
            path: "/work/trees/checkout",
            branch: "feat/checkout",
            project: "Sample Shop",
            threads: [{ threadId: "thread-checkout", title: "Checkout Rework" }],
          },
        ],
      });
      const evidence = parseJson((yield* home.run("evidence", "list", "--json")).stdout);
      assert.isTrue(evidence.complete);
      assert.deepStrictEqual(
        evidence.results.map((result: Record<string, unknown>) => [
          result["sequence"],
          result["verdict"],
        ]),
        [
          [5, "passed"],
          [4, "failed"],
          [3, "blocked"],
        ],
      );
      const newest = parseJson(
        (yield* home.run("evidence", "list", "--limit", "1", "--json")).stdout,
      );
      assert.strictEqual(newest.results.length, 1);
      assert.isFalse(newest.complete);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("finds a thread by title and prints its link without opening it", () =>
    Effect.gen(function* () {
      const home = yield* startedHome();
      assert.deepStrictEqual(
        parseJson((yield* home.run("session", "open", "checkout", "--json")).stdout),
        {
          threadId: "thread-checkout",
          title: "Checkout Rework",
          url: `${ORIGIN}/inspect-test-environment/thread-checkout`,
          opened: false,
        },
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("shows the changes for a thread and for its worktree", () =>
    Effect.gen(function* () {
      const home = yield* startedHome();
      const byThread = yield* home.run("file", "diff", "thread-checkout", "--json");
      const changes = parseJson(byThread.stdout);
      assert.deepStrictEqual(Object.keys(changes), ["threadId", "title", "cwd", "sources"]);
      assert.strictEqual(changes.cwd, "/work/trees/checkout");
      for (const worktree of ["/work/trees/checkout", "feat/checkout", "checkout"]) {
        const byWorktree = yield* home.run("file", "diff", "--worktree", worktree);
        assert.include(byWorktree.stdout, "+checkout change");
      }
      assert.deepStrictEqual(
        yield* home.query(
          "SELECT DISTINCT scopes, revoked_at IS NOT NULL AS revoked FROM auth_sessions",
        ),
        [{ scopes: '["orchestration:read","review:write"]', revoked: 1 }],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("stops on unknown, ambiguous and missing targets", () =>
    Effect.gen(function* () {
      const home = yield* startedHome();
      const fails = Effect.fnUntraced(function* (
        args: ReadonlyArray<string>,
        ...expected: ReadonlyArray<string>
      ) {
        const result = yield* home.run(...args);
        assert.isFalse(result.ok);
        assert.strictEqual(result.stdout, "");
        for (const text of expected) assert.include(result.stderr, text);
      });
      yield* fails(["session", "open", "nothing"], 'No thread matches "nothing"');
      yield* fails(
        ["session", "open", "docs", "--json"],
        '"docs" matches 2 threads',
        "thread-docs",
        "thread-links",
      );
      yield* fails(["file", "diff", "--worktree", "nope"], "No open thread uses a worktree");
      yield* fails(["file", "diff"], "Name either a thread or a worktree");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("says so when no server is running", () =>
    Effect.gen(function* () {
      const home = yield* makeHome();
      const result = yield* home.run("status", "--json");
      assert.isFalse(result.ok);
      assert.strictEqual(result.stdout, "");
      assert.include(result.stderr, "No running CodeWrench server found.");
      assert.deepStrictEqual(home.requests, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a refused request as missing permission and still revokes its session", () =>
    Effect.gen(function* () {
      const home = yield* startedHome({
        "/api/orchestration/shell": () => ({
          status: 403,
          body: {
            _tag: "EnvironmentScopeRequiredError",
            code: "insufficient_scope",
            requiredScope: "orchestration:read",
            traceId: "trace-1",
          },
        }),
      });
      const result = yield* home.run("agents", "list");
      assert.isFalse(result.ok);
      assert.include(result.stderr, "permission to read its work is missing");
      assert.deepStrictEqual(
        (yield* home.query<{ open: number }>(
          "SELECT COUNT(*) AS open FROM auth_sessions WHERE revoked_at IS NULL",
        ))[0]?.open,
        0,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("names the owner's folder when this user cannot open it", () =>
    Effect.gen(function* () {
      const home = yield* startedHome();
      NodeFS.rmSync(home.dbPath);
      const result = yield* home.run("status");
      assert.isFalse(result.ok);
      assert.include(result.stderr, "Run this as the user that owns");
      assert.isFalse(NodeFS.existsSync(home.dbPath));
      assert.deepStrictEqual(home.requests, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses an older server's database instead of migrating it", () =>
    Effect.gen(function* () {
      const home = yield* startedHome();
      yield* home.query(
        `DELETE FROM effect_sql_migrations WHERE migration_id = (${unmigrated.replace(" AS latest", "")})`,
        false,
      );
      const before = yield* home.query<{ latest: number }>(unmigrated);
      const result = yield* home.run("status");
      assert.isFalse(result.ok);
      assert.include(result.stderr, "are different versions");
      assert.strictEqual(
        (yield* home.query<{ latest: number }>(unmigrated))[0]?.latest,
        before[0]?.latest,
      );
      assert.deepStrictEqual(home.requests, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("says the versions differ when the server does not have a route", () =>
    Effect.gen(function* () {
      const home = yield* startedHome();
      const result = yield* home.run("file", "diff", "thread-docs");
      assert.isFalse(result.ok);
      assert.include(result.stderr, "are different versions");

      // An installed server answers unknown addresses with the web app instead of a 404.
      const installed = yield* startedHome({}, { webPage: true });
      const page = yield* installed.run("status");
      assert.isFalse(page.ok);
      assert.include(page.stderr, "are different versions");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("sends no token when another server took the recorded port", () =>
    Effect.gen(function* () {
      const home = yield* startedHome();
      NodeFS.writeFileSync(home.environmentIdPath, "someone-else\n");
      const result = yield* home.run("status");
      assert.isFalse(result.ok);
      assert.include(result.stderr, "does not use");
      assert.deepStrictEqual(home.requests, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a changed file from steering the terminal", () =>
    Effect.gen(function* () {
      const path = "/api/review/threads/thread-checkout/changes";
      const home = yield* startedHome({
        [path]: () => {
          const body = replies[path]?.(new URL(ORIGIN)).body as {
            readonly sources: ReadonlyArray<object>;
          };
          const diff = "+\u001b]0;owned\u0007a\tb\u202e\n+next\n";
          return { body: { ...body, sources: [{ ...body.sources[0], diff }] } };
        },
      });
      const result = yield* home.run("file", "diff", "thread-checkout");
      assert.include(result.stdout, "+]0;owneda\tb\n+next");
      const json = yield* home.run("file", "diff", "thread-checkout", "--json");
      assert.include(parseJson(json.stdout).sources[0].diff, "\u001b]0;owned");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
