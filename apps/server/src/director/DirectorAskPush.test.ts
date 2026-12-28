import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type {
  DirectorBoard,
  DirectorEvent,
  DirectorItem,
  DirectorItemId,
  ThreadId,
} from "@t3tools/contracts";
import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import * as DevicePush from "../push/DevicePush.ts";
import * as DirectorAskPush from "./DirectorAskPush.ts";
import * as DirectorStore from "./DirectorStore.ts";

const question = (id: string, text: string, extra: Partial<DirectorItem> = {}) =>
  makeItem({
    id: id as DirectorItemId,
    state: "needs_owner",
    title: `Item ${id}`,
    question: text,
    ...extra,
  });

/** A server with its own alert service over the same state folder: building it again is a restart. */
const makeServer = (stateRoot: string) => {
  const world = {
    board: makeBoard({ items: [] }) as DirectorBoard,
    pushed: [] as DevicePush.SummaryAlert[],
    sourceKeys: new Map<string, string>(),
  };
  const layer = DirectorAskPush.layer.pipe(
    Layer.provide(
      Layer.mock(DirectorStore.DirectorStore)({
        board: Effect.sync(() => world.board),
        changes: Stream.never,
        sourceKeys: (ids) =>
          Effect.sync(
            () =>
              new Map(
                ids.flatMap((id) => {
                  const key = world.sourceKeys.get(id);
                  return key === undefined ? [] : [[id, key] as const];
                }),
              ),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(DevicePush.DevicePush)({
        sendSummary: (alert) =>
          Effect.sync(() => {
            world.pushed.push(alert);
            return "sent" as const;
          }),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), stateRoot)),
  );
  const check = DirectorAskPush.DirectorAskPush.pipe(
    Effect.flatMap((alerts) => alerts.check),
    Effect.provide(layer),
  );
  return { world, check };
};

const tempRoot = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "director-ask-push-test-" });
});

it.layer(NodeServices.layer)("DirectorAskPush", (it) => {
  describe("check", () => {
    it.effect("takes note of open questions the first time, then alerts once per urgent one", () =>
      Effect.gen(function* () {
        const server = makeServer(yield* tempRoot);
        server.world.board = makeBoard({ items: [question("old", "Already open?")] });
        yield* server.check;
        assert.deepEqual(server.world.pushed, []);

        server.world.board = makeBoard({
          items: [
            question("old", "Already open?"),
            question("new", "Send the invoice to Jo now?", { threadId: "thread-1" as ThreadId }),
            question("ok", "Pay for the domain?", {
              questionKind: "allow",
              lastError: "Hard stop: purchase.",
            }),
            // Not urgent: it waits for the digest, and is not alerted later either.
            question("routine", "Done?", { questionKind: "confirm_done" }),
            question("delete", "Delete the old folder?", {
              questionKind: "allow",
              lastError: "Hard stop: delete data.",
            }),
          ],
        });
        yield* server.check;
        yield* server.check;
        assert.deepEqual(
          server.world.pushed.map((alert) => [alert.title, alert.body, alert.threadId]),
          [
            ["Director asks", "Send the invoice to Jo now?", "thread-1"],
            ["Director needs your OK", "Pay for the domain?", null],
          ],
        );
        assert.isTrue(server.world.pushed.every((alert) => alert.event === "director_ask"));
        assert.equal(server.world.pushed[0]?.collapseId, "director-ask-new");
      }),
    );

    it.effect("alerts again when an answered item asks something else", () =>
      Effect.gen(function* () {
        const server = makeServer(yield* tempRoot);
        yield* server.check;
        server.world.sourceKeys.set("a", "lead:ann");
        server.world.board = makeBoard({ items: [question("a", "First?")] });
        yield* server.check;
        server.world.board = makeBoard({ items: [] });
        yield* server.check;
        server.world.board = makeBoard({ items: [question("a", "Second?")] });
        yield* server.check;
        assert.deepEqual(
          server.world.pushed.map((alert) => alert.body),
          ["First?", "Second?"],
        );
        assert.deepEqual(
          server.world.pushed.map((alert) => alert.decisionKey),
          ["a", "a"],
        );
      }),
    );

    it.effect("alerts again when an urgent question comes back unchanged after a bare retry", () =>
      Effect.gen(function* () {
        const server = makeServer(yield* tempRoot);
        yield* server.check;
        server.world.sourceKeys.set("a", "lead:ann");
        server.world.board = makeBoard({ items: [question("a", "First?")] });
        yield* server.check;
        server.world.board = makeBoard({ items: [] });
        yield* server.check;
        server.world.board = makeBoard({
          items: [question("a", "First?", { questionTimesAsked: 2 })],
        });
        yield* server.check;
        assert.deepEqual(
          server.world.pushed.map((alert) => alert.body),
          ["First?", "First?"],
        );
      }),
    );

    it.effect("after a restart alerts only for what was asked while it was down", () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const before = makeServer(root);
        yield* before.check;
        before.world.board = makeBoard({ items: [question("a", "Asked before? Sign in again.")] });
        yield* before.check;
        assert.equal(before.world.pushed.length, 1);

        const after = makeServer(root);
        after.world.board = makeBoard({
          items: [
            question("a", "Asked before? Sign in again."),
            question("b", "Asked while down? Refund the deposit."),
          ],
        });
        yield* after.check;
        yield* after.check;
        assert.deepEqual(
          after.world.pushed.map((alert) => alert.body),
          ["Asked while down? Refund the deposit."],
        );
      }),
    );

    it.effect("does not repeat Team Inbox's open questions after a restart", () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const externalBoard = (ids: ReadonlyArray<string> | null) =>
          makeBoard({
            items: [],
            waitingOnYou: {
              pullRequests: null,
              ...(ids === null
                ? {}
                : {
                    externalQuestions: ids.map((id) => ({
                      id,
                      lane: "inbox",
                      question: `Question ${id}?`,
                      clientName: id,
                      clientMessage: null,
                      proposedReply: null,
                      channel: "EMAIL",
                      subject: null,
                      urgent: true,
                      portalUrl: "https://portal.example.test/inbox",
                      createdAt: "2026-12-26T18:00:00.000Z",
                      ageMinutes: 5,
                    })),
                  }),
              deferred: [],
              caps: { perScan: 3, perDay: 10, open: 10 },
              scannedAt: "2026-12-26T18:05:00.000Z",
            },
          });
        const before = makeServer(root);
        yield* before.check;
        before.world.board = externalBoard(["old"]);
        yield* before.check;
        assert.equal(before.world.pushed.length, 1);

        const after = makeServer(root);
        // The board starts empty, then a scan runs whose read of the questions failed.
        yield* after.check;
        after.world.board = externalBoard(null);
        yield* after.check;
        after.world.board = externalBoard(["old", "new"]);
        yield* after.check;
        assert.deepEqual(
          after.world.pushed.map((alert) => alert.body),
          ["Question new?"],
        );

        // Read and closed is known, so the same question asked again alerts again.
        after.world.board = externalBoard([]);
        yield* after.check;
        after.world.board = externalBoard(["old"]);
        yield* after.check;
        assert.equal(after.world.pushed.length, 2);
      }),
    );

    it.effect("sends one alert per new daily digest, with the open-question count", () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const server = makeServer(root);
        const digest = (sequence: number, at: string): DirectorEvent => ({
          sequence,
          at,
          kind: "digest.daily",
          actor: "director",
          itemId: null,
          initiativeId: null,
          laneAgentId: null,
          summary: "Done 1, doing 0, needs you 2. Open questions (2): A; B.",
          detail: null,
        });
        const questions = [question("a", "Done?"), question("b", "Run it again?")];
        // A digest already written when this first looks is only taken note of.
        server.world.board = makeBoard({
          items: questions,
          digest: digest(1, "2026-11-16T12:00:00.000Z"),
        });
        yield* server.check;
        assert.deepEqual(server.world.pushed, []);

        server.world.board = makeBoard({
          items: questions,
          digest: digest(2, "2026-11-17T12:00:00.000Z"),
        });
        yield* server.check;
        yield* server.check;
        assert.deepEqual(
          server.world.pushed.map((alert) => [alert.title, alert.subtitle, alert.body]),
          [
            [
              "Director Daily Digest",
              "2 Open Questions",
              "Done 1, doing 0, needs you 2. Open questions (2): A; B.",
            ],
          ],
        );

        // A restart does not send the same digest again.
        const after = makeServer(root);
        after.world.board = server.world.board;
        yield* after.check;
        assert.deepEqual(after.world.pushed, []);
      }),
    );

    it.effect("starts over quietly when its saved state cannot be read", () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const first = makeServer(root);
        yield* first.check;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(process.cwd(), root)),
        );
        yield* fileSystem.writeFileString(path.join(stateDir, "director-ask-push.json"), "{broken");

        const second = makeServer(root);
        second.world.board = makeBoard({ items: [question("a", "Open already?")] });
        yield* second.check;
        assert.deepEqual(second.world.pushed, []);
      }),
    );
  });
});
