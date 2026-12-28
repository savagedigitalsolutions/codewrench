import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  type AuthEnvironmentScope,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  type OrchestrationV2ThreadShell,
  type Project,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { Etag, HttpPlatform, HttpRouter } from "effect/unstable/http";
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { reviewHttpApiLayer } from "./http.ts";
import * as ReviewService from "./ReviewService.ts";
import * as ThreadChanges from "./ThreadChanges.ts";

class Api extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.review) {}

const projectId = ProjectId.make("project-1");

const makeApp = Effect.fn("test.makeApp")(function* (input: {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly worktreePath: string | null;
  readonly workspaceRoot: string;
  readonly deleted?: boolean;
}) {
  const readFolders: Array<string> = [];
  const app = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(reviewHttpApiLayer),
    Layer.provide(ThreadChanges.layer),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed(
            threadId === "thread-1"
              ? ({
                  id: ThreadId.make("thread-1"),
                  projectId,
                  worktreePath: input.worktreePath,
                  deletedAt: input.deleted ? DateTime.makeUnsafe(0) : null,
                } as OrchestrationV2ThreadShell)
              : null,
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: () =>
          Effect.succeedSome({ id: projectId, workspaceRoot: input.workspaceRoot } as Project),
      }),
    ),
    Layer.provide(
      Layer.mock(ReviewService.ReviewService)({
        getDiffPreview: ({ cwd }) =>
          Effect.sync(() => {
            readFolders.push(cwd);
            return { cwd, generatedAt: DateTime.makeUnsafe(0), sources: [] };
          }),
      }),
    ),
    Layer.provide(
      Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
        effect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            sessionId: AuthSessionId.make("test"),
            subject: "cli",
            method: "bearer-access-token",
            scopes: new Set(input.scopes),
          }),
        ),
      ),
    ),
    Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
    Layer.provide(NodeServices.layer),
  );
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() => HttpRouter.toWebHandler(app, { disableLogger: true })),
    ({ dispose }) => Effect.promise(dispose),
  );
  return {
    readFolders,
    changes: (threadId: string) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://localhost/api/review/threads/${threadId}/changes`),
        );
        return { status: response.status, body: await response.json() };
      }),
  };
});

describe("thread changes route", () => {
  it.effect("reads the thread's worktree, or its project when it has none", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const worktree = yield* fs.makeTempDirectoryScoped();
      const workspaceRoot = yield* fs.makeTempDirectoryScoped();
      const scopes = ["review:write"] as const;

      const own = yield* makeApp({ scopes, worktreePath: worktree, workspaceRoot });
      const ownChanges = yield* own.changes("thread-1");
      assert.strictEqual(ownChanges.status, 200);
      assert.strictEqual(ownChanges.body.cwd, worktree);

      const shared = yield* makeApp({ scopes, worktreePath: null, workspaceRoot });
      assert.strictEqual((yield* shared.changes("thread-1")).body.cwd, workspaceRoot);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a session without the review scope before touching a folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped();
      const app = yield* makeApp({
        scopes: ["orchestration:read"],
        worktreePath: null,
        workspaceRoot,
      });
      const refused = yield* app.changes("thread-1");
      assert.strictEqual(refused.status, 403);
      assert.strictEqual(refused.body.requiredScope, "review:write");
      assert.deepStrictEqual(app.readFolders, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("answers 404 for unknown and deleted threads and 422 for a removed worktree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped();
      const input = {
        scopes: ["review:write"],
        worktreePath: `${workspaceRoot}/gone`,
        workspaceRoot,
      } as const;
      const app = yield* makeApp(input);
      assert.strictEqual((yield* app.changes("thread-2")).status, 404);
      const missing = yield* app.changes("thread-1");
      assert.strictEqual(missing.status, 422);
      assert.strictEqual(missing.body.reason, "workspace_missing");
      const deleted = yield* makeApp({ ...input, deleted: true });
      assert.strictEqual((yield* deleted.changes("thread-1")).status, 404);
      assert.deepStrictEqual([...app.readFolders, ...deleted.readFolders], []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
