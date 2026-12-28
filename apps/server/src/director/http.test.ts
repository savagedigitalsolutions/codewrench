import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  type AuthEnvironmentScope,
  type DirectorBoard,
  DirectorBoardError,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import { makeBoard } from "@t3tools/shared/director2Fixtures";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Etag, HttpPlatform, HttpRouter } from "effect/unstable/http";
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi";

import * as DirectorStore from "./DirectorStore.ts";
import { directorHttpApiLayer } from "./http.ts";

const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Any));

class Api extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.director) {}

const makeApp = Effect.fn("test.makeApp")(function* (input: {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly board?: Effect.Effect<DirectorBoard, DirectorBoardError>;
}) {
  const pages: Array<unknown> = [];
  let boardReads = 0;
  const board = input.board ?? Effect.succeed(makeBoard({ items: [] }) as DirectorBoard);
  const app = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(directorHttpApiLayer),
    Layer.provide(
      Layer.mock(DirectorStore.DirectorStore)({
        board: Effect.suspend(() => {
          boardReads += 1;
          return board;
        }),
        eventsPage: (page) =>
          Effect.sync(() => {
            pages.push(page);
            return { events: [], nextBeforeSequence: null };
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
    pages,
    boardReads: () => boardReads,
    get: (path: string) =>
      Effect.promise(async () => {
        const response = await handler(new Request(`http://localhost/api/director/${path}`));
        return { status: response.status, text: await response.text() };
      }),
  };
});

describe("director read routes", () => {
  it.effect("serves the board and one page of events to a read session", () =>
    Effect.gen(function* () {
      const app = yield* makeApp({ scopes: ["orchestration:read"] });
      const board = yield* app.get("board");
      assert.strictEqual(board.status, 200);
      assert.deepStrictEqual(parseJson(board.text).items, []);
      const events = yield* app.get("events?kindPrefix=item.&limit=50&beforeSequence=9");
      assert.strictEqual(events.status, 200);
      assert.deepStrictEqual(app.pages, [{ kindPrefix: "item.", limit: 50, beforeSequence: 9 }]);
      assert.strictEqual((yield* app.get("events?limit=5000")).status, 400);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a session without the read scope", () =>
    Effect.gen(function* () {
      const app = yield* makeApp({ scopes: ["access:read"] });
      assert.strictEqual((yield* app.get("board")).status, 403);
      assert.strictEqual((yield* app.get("events")).status, 403);
      assert.strictEqual(app.boardReads(), 0);
      assert.deepStrictEqual(app.pages, []);
    }).pipe(Effect.scoped),
  );

  it.effect("answers a storage failure with a plain 500", () =>
    Effect.gen(function* () {
      const app = yield* makeApp({
        scopes: ["orchestration:read"],
        board: Effect.fail(new DirectorBoardError({ reason: "storage", detail: "disk path" })),
      });
      const failed = yield* app.get("board");
      assert.strictEqual(failed.status, 500);
      assert.strictEqual(parseJson(failed.text).reason, "director_read_failed");
      assert.notInclude(failed.text, "disk path");
    }).pipe(Effect.scoped),
  );
});
