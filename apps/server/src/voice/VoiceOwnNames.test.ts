import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as VoiceBusinessFacts from "./voiceBusinessFacts.ts";
import * as VoiceOwnNames from "./VoiceOwnNames.ts";

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
const project = (title: string, id = title) => ({ id, title });
const thread = (title: string, projectId = "none", id = title) => ({ id, title, projectId });
const NOTHING: VoiceOwnNames.OwnNames = { projects: [], threads: [], spoken: [], owner: null };
type Read<A> = () => Effect.Effect<A>;

const namesFrom = (from: {
  readonly projects?: Read<ReadonlyArray<ReturnType<typeof project>>>;
  readonly threads?: Read<ReadonlyArray<ReturnType<typeof thread>>>;
  readonly agents?: Read<ReadonlyArray<unknown>>;
  readonly facts?: Read<unknown>;
}) =>
  VoiceOwnNames.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ProjectService.ProjectService, {
          listShells: from.projects ?? (() => Effect.succeed([])),
        } as unknown as ProjectService.ProjectService["Service"]),
        Layer.succeed(ThreadManagement.ThreadManagementService, {
          getShellSnapshot: () =>
            Effect.map(from.threads?.() ?? Effect.succeed([]), (threads) => ({ threads })),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Layer.succeed(AgentWorkspace.AgentWorkspace, {
          list: Effect.suspend(from.agents ?? (() => Effect.succeed([]))),
          threadAgent: () => Effect.succeed(null),
        } as unknown as AgentWorkspace.AgentWorkspace["Service"]),
        Layer.succeed(VoiceBusinessFacts.VoiceBusinessFacts, {
          read: Effect.suspend(from.facts ?? (() => Effect.succeed(null))),
        } as unknown as VoiceBusinessFacts.VoiceBusinessFacts["Service"]),
      ),
    ),
  );
const readOnce = Effect.gen(function* () {
  const names = yield* VoiceOwnNames.readOwnNames;
  yield* names;
  yield* settle;
  return yield* names;
});

describe("VoiceOwnNames", () => {
  it("reads the apps that are switched on, as they may be spoken", () => {
    const server = (name: string, enabled: boolean) => ({ id: name, name, enabled });
    assert.deepStrictEqual(
      VoiceOwnNames.connectedAppNames({
        externalMcpServers: [server("Postbox", true), server("Old Books", false)],
      } as unknown as Parameters<typeof VoiceOwnNames.connectedAppNames>[0]),
      ["Postbox"],
    );
    assert.deepStrictEqual(VoiceOwnNames.connectedAppNames(null), []);
  });

  it.effect("never makes a turn wait, and keeps the last names when a read fails", () => {
    let projectReads = 0;
    let titles = ["Example Studio"];
    return Effect.gen(function* () {
      const names = yield* VoiceOwnNames.readOwnNames;
      assert.deepStrictEqual(yield* names, NOTHING);
      yield* settle;
      const first = {
        ...NOTHING,
        projects: ["Example Studio"],
        threads: ["Fix the LumenPay screen", "Oldest"],
      };
      assert.deepStrictEqual(yield* names, first);
      yield* settle;
      assert.strictEqual(projectReads, 1);

      titles = [];
      yield* TestClock.adjust("4 minutes");
      yield* names;
      yield* settle;
      assert.strictEqual(projectReads, 2);
      assert.deepStrictEqual(yield* names, first);

      titles = ["Blue Heron"];
      yield* TestClock.adjust("4 minutes");
      yield* names;
      yield* settle;
      assert.deepStrictEqual((yield* names).projects, ["Blue Heron"]);
    }).pipe(
      Effect.provide(
        namesFrom({
          projects: () => {
            projectReads++;
            return titles.length === 0
              ? Effect.die("unreadable")
              : Effect.succeed(titles.map((title) => project(title)));
          },
          threads: () => Effect.succeed([thread("Oldest"), thread("Fix the LumenPay screen")]),
        }),
      ),
    );
  });

  it.effect("puts the projects last worked in first, then the newest", () =>
    Effect.gen(function* () {
      // Both lists arrive oldest first, as the server gives them.
      const { projects, threads } = yield* readOnce;
      assert.deepStrictEqual(projects.slice(0, 4), ["Made 3", "Made 70", "Made 99", "Made 98"]);
      assert.lengthOf(projects, 60);
      assert.deepStrictEqual(threads, ["Newest", "Middle", "First"]);
    }).pipe(
      Effect.provide(
        namesFrom({
          projects: () =>
            Effect.succeed(Array.from({ length: 100 }, (_, at) => project(`Made ${at}`, `p${at}`))),
          threads: () =>
            Effect.succeed([
              thread("First", "p3"),
              thread("Middle", "p70"),
              thread("Newest", "p3"),
            ]),
        }),
      ),
    ),
  );

  it.effect("leaves out the threads of a private lane, and those about private money", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual((yield* readOnce).threads, ["Fix the LumenPay screen"]);
    }).pipe(
      Effect.provide(
        namesFrom({
          threads: () =>
            Effect.succeed([
              thread("Fix the LumenPay screen"),
              thread("SecretPlan one", "none", "agent:org:finance-admin"),
              thread("SecretPlan two", "none", "worker-1"),
              thread("Our mortgage at BigBank"),
            ]),
          agents: () =>
            Effect.succeed([
              {
                profile: { id: "org:finance-admin" },
                primaryThreadId: null,
                threadIds: ["worker-1"],
              },
            ]),
        }),
      ),
    ),
  );

  it.effect("uses no title at all while it cannot tell which are private", () =>
    Effect.gen(function* () {
      const names = yield* readOnce;
      assert.deepStrictEqual(names.threads, []);
      assert.deepStrictEqual(names.projects, ["Example Studio"]);
    }).pipe(
      Effect.provide(
        namesFrom({
          projects: () => Effect.succeed([project("Example Studio")]),
          threads: () => Effect.succeed([thread("Fix the LumenPay screen")]),
          agents: () => Effect.die("unreadable"),
        }),
      ),
    ),
  );

  it.effect("reads the names and the owner's name from their own file", () => {
    let file: unknown = { names: ["Postbox", "Acme Books"], owner: "Sam" };
    return Effect.gen(function* () {
      const names = yield* VoiceOwnNames.readOwnNames;
      const again = Effect.gen(function* () {
        yield* TestClock.adjust("4 minutes");
        yield* names;
        yield* settle;
        const { spoken, owner } = yield* names;
        return { spoken, owner };
      });
      const both = { spoken: ["Postbox", "Acme Books"], owner: "Sam" };
      assert.deepStrictEqual(yield* again, both);
      // A file that cannot be read for a moment leaves them; one without them takes them away.
      file = null;
      assert.deepStrictEqual(yield* again, both);
      file = {};
      assert.deepStrictEqual(yield* again, { spoken: [], owner: null });
    }).pipe(Effect.provide(namesFrom({ facts: () => Effect.succeed(file) })));
  });

  it.effect("knows no names where nothing reads them", () =>
    Effect.gen(function* () {
      const names = yield* VoiceOwnNames.readOwnNames;
      assert.deepStrictEqual(yield* names, NOTHING);
    }),
  );
});
