import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  type DirectorItemId,
  type DirectorBoardError,
  type OrchestrationV2ThreadShell,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { directorItemThreadId } from "../director/DirectorDispatch.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as DevicePush from "../push/DevicePush.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
import * as VoiceWorkReports from "./VoiceWorkReports.ts";

const json = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const T0 = Date.parse("2027-03-09T15:00:00.000Z");
const MINUTE = 60_000;
const at = (ms: number) => DateTime.makeUnsafe(ms);

type Alert = Parameters<DevicePush.DevicePush["Service"]["sendSummary"]>[0];

interface World {
  readonly shells: Map<string, OrchestrationV2ThreadShell>;
  readonly pushed: Alert[];
  /** What the phones make of the next alert. Only a sent one is kept in `pushed`. */
  delivery?: DevicePush.SummaryDelivery;
  offered?: number;
}

const shell = (id: string, change: Partial<OrchestrationV2ThreadShell>) =>
  ({
    id: ThreadId.make(id),
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    title: id,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    archivedAt: null,
    latestRunId: RunId.make(`run-${id}`),
    latestRunCompletedAt: null,
    updatedAt: at(T0),
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    ...change,
  }) as unknown as OrchestrationV2ThreadShell;

/** One server lifetime over the test's database. Running a second one is a restart. */
const server = <A, E>(
  world: World,
  use: (server: {
    readonly work: VoiceWorkReports.VoiceWorkReports["Service"];
    readonly store: DirectorStore.DirectorStore["Service"];
    readonly agents: AgentWorkspace.AgentWorkspace["Service"];
    readonly turn: VoiceDirectorTools.VoiceDirectorTools["Service"]["turn"];
    readonly noteSpoken: NonNullable<
      VoiceDirectorTools.VoiceDirectorTools["Service"]["noteSpoken"]
    >;
  }) => Effect.Effect<A, E, SqlClient.SqlClient>,
  { on = true } = {},
) =>
  Effect.gen(function* () {
    const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
    return yield* use({
      work: yield* VoiceWorkReports.VoiceWorkReports,
      store: yield* DirectorStore.DirectorStore,
      agents: yield* AgentWorkspace.AgentWorkspace,
      turn: tools.turn,
      noteSpoken: tools.noteSpoken!,
    });
  }).pipe(
    Effect.provide(
      VoiceDirectorTools.layer.pipe(
        Layer.provideMerge(VoiceWorkReports.layer),
        Layer.provideMerge(
          Layer.succeed(VoiceDirectorLlm.VoiceDirectorLlm, {
            respond: () => Effect.succeed({ kind: "answer" as const, speech: "Here to help." }),
            converse: () => Effect.succeed({ kind: "answer" as const, speech: "Here to help." }),
            word: () => Effect.succeed(false),
          }),
        ),
        Layer.provideMerge(DirectorStore.layer),
        Layer.provideMerge(AgentWorkspace.layer),
        Layer.provideMerge(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(world.shells.get(id) ?? null),
            getThreadRecords: () => Effect.succeed({ turnItems: [] } as never),
            streamDomainEvents: Stream.never,
          }),
        ),
        Layer.provideMerge(
          Layer.mock(DevicePush.DevicePush)({
            sendSummary: (alert) =>
              Effect.sync(() => {
                world.offered = (world.offered ?? 0) + 1;
                const delivery = world.delivery ?? "sent";
                if (delivery === "sent") world.pushed.push(alert);
                return delivery;
              }),
          }),
        ),
        Layer.provideMerge(
          ServerSettingsService.layerTest({
            director2: { enabled: true, voiceDirectorCall: true, voiceDirectorReportsBack: on },
          }),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      ),
      { local: true },
    ),
  );

const run = <A, E>(use: (world: World) => Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    return yield* use({ shells: new Map(), pushed: [] });
  }).pipe(Effect.provide(SqlitePersistenceMemory));

const asked = (id: string, title: string) => ({
  callId: "call-0",
  kind: "session" as const,
  threadId: ThreadId.make(id),
  title,
  askedAtMs: T0,
});
const ended = (id: string, status: "completed" | "failed", minutes = 1) =>
  shell(id, { status, latestRunCompletedAt: at(T0 + minutes * MINUTE) });
const bodies = (world: World) => world.pushed.map(({ body }) => body);

describe("one alert when work asked for on a call ends", () => {
  it.effect("across repeated checks and a restart", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* server(world, ({ work }) =>
          Effect.gen(function* () {
            yield* work.track(asked("a", "Fix the menu"));
            world.shells.set("a", shell("a", {}));
            yield* work.check;
            assert.isEmpty(world.pushed);
            world.shells.set("a", ended("a", "completed"));
            yield* work.check;
            yield* work.check;
          }),
        );
        yield* server(world, ({ work }) => work.check.pipe(Effect.andThen(work.check)));
        assert.deepEqual(bodies(world), ["The job you asked for, Fix the menu, is done."]);
        assert.match(world.pushed[0]!.topicId!, /^work:[\w-]+$/);
        assert.equal(world.pushed[0]!.phase, "completed");
      }),
    ),
  );

  it.effect("also when it ended while the server was down", () =>
    run((world) =>
      Effect.gen(function* () {
        world.shells.set("a", shell("a", {}));
        yield* server(world, ({ work }) => work.track(asked("a", "Fix the menu")));
        world.shells.set("a", ended("a", "failed"));
        yield* server(world, ({ work }) => work.check);
        yield* server(world, ({ work }) => work.check);
        assert.deepEqual(bodies(world), ["The job you asked for, Fix the menu, failed."]);
      }),
    ),
  );

  it.effect("when a restart cut it off, only after the server had time to resume it", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* server(world, ({ work }) =>
          Effect.all([
            work.track(asked("resumed", "Fix the menu")),
            work.track(asked("left", "Sort the photos")),
            work.track(asked("person", "Rename the files")),
          ]),
        );
        const cut = { status: "cancelled", latestRunCompletedAt: at(T0 + MINUTE) } as const;
        world.shells.set("resumed", shell("resumed", { ...cut, stoppedByRestart: true }));
        world.shells.set("left", shell("left", { ...cut, stoppedByRestart: true }));
        world.shells.set("person", shell("person", cut));
        // Down for an hour: the work is not called stuck before it could be resumed.
        yield* TestClock.setTime(T0 + 60 * MINUTE);
        yield* server(world, ({ work }) =>
          Effect.gen(function* () {
            yield* work.check;
            assert.isEmpty(world.pushed);
            world.shells.set("resumed", ended("resumed", "completed", 61));
            yield* TestClock.setTime(T0 + 76 * MINUTE);
            yield* work.check;
          }),
        );
        assert.deepEqual(bodies(world), [
          "The job you asked for, Fix the menu, is done.",
          "The job you asked for, Sort the photos, stopped partway and needs a look.",
        ]);
      }),
    ),
  );

  it.effect("when it asks something, and once more when it then finishes", () =>
    run((world) =>
      server(world, ({ work }) =>
        Effect.gen(function* () {
          yield* work.track(asked("a", "Fix the menu"));
          const question = (id: string, ms: number) =>
            shell("a", {
              status: "waiting",
              pendingRuntimeRequest: {
                id: RuntimeRequestId.make(id),
                kind: "user_input",
                createdAt: at(ms),
              } as unknown as NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>,
            });
          // A question from before the request is not this work's.
          world.shells.set("a", question("old", T0 - MINUTE));
          yield* work.check;
          assert.isEmpty(world.pushed);
          world.shells.set("a", question("new", T0 + MINUTE));
          yield* work.check;
          yield* work.check;
          world.shells.set("a", shell("a", {}));
          yield* work.check;
          world.shells.set("a", ended("a", "completed", 5));
          yield* work.check;
          assert.deepEqual(bodies(world), [
            "The job you asked for, Fix the menu, is stuck, waiting for your answer.",
            "The job you asked for, Fix the menu, is done.",
          ]);
        }),
      ),
    ),
  );

  it.effect("when it broke off and nothing picked it up for 15 minutes", () =>
    run((world) =>
      server(world, ({ work }) =>
        Effect.gen(function* () {
          yield* work.track(asked("a", "Fix the menu"));
          world.shells.set(
            "a",
            shell("a", { status: "interrupted", latestRunCompletedAt: at(T0 + MINUTE) }),
          );
          yield* TestClock.setTime(T0 + 14 * MINUTE);
          yield* work.check;
          assert.isEmpty(world.pushed);
          yield* TestClock.setTime(T0 + 17 * MINUTE);
          yield* work.check;
          assert.deepEqual(bodies(world), [
            "The job you asked for, Fix the menu, stopped partway and needs a look.",
          ]);
        }),
      ),
    ),
  );

  it.effect("never for an ending from before it was asked", () =>
    run((world) =>
      server(world, ({ work }) =>
        Effect.gen(function* () {
          world.shells.set("a", ended("a", "completed", -5));
          yield* work.track(asked("a", "Fix the menu"));
          yield* work.check;
          assert.isEmpty(world.pushed);
        }),
      ),
    ),
  );

  it.effect("with a plain line when the title is not for a lock screen", () =>
    run((world) =>
      server(world, ({ work }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* work.track(asked("a", "Collect the $4,500 deposit from ann@example.com"));
          world.shells.set("a", ended("a", "completed"));
          yield* work.check;
          assert.deepEqual(bodies(world), ["Something you asked for on a call is done."]);
          assert.notMatch(json(yield* sql`SELECT * FROM director_voice_work`), /4,500|example/);
        }),
      ),
    ),
  );

  it.effect("after quiet hours, once, when no phone could show it before", () =>
    run((world) =>
      Effect.gen(function* () {
        world.delivery = "held";
        yield* server(world, ({ work }) =>
          Effect.gen(function* () {
            yield* work.track(asked("a", "Fix the menu"));
            world.shells.set("a", ended("a", "completed"));
            yield* work.check;
            yield* TestClock.setTime(T0 + 8 * 60 * MINUTE);
            yield* work.check;
          }),
        );
        assert.equal(world.offered, 2);
        world.delivery = "sent";
        yield* server(world, ({ work }) => work.check.pipe(Effect.andThen(work.check)));
        yield* server(world, ({ work }) => work.check);
        assert.deepEqual(bodies(world), ["The job you asked for, Fix the menu, is done."]);
        assert.equal(world.offered, 3);
      }),
    ),
  );

  it.effect("no more once it is a day old, was told on a call, or no phone wants it", () =>
    run((world) =>
      server(world, ({ work, turn }) =>
        Effect.gen(function* () {
          const offer = (delivery: DevicePush.SummaryDelivery) =>
            Effect.sync(() => {
              world.delivery = delivery;
              world.offered = 0;
            }).pipe(Effect.andThen(work.check));
          yield* work.track(asked("told", "Menu"));
          world.shells.set("told", ended("told", "completed"));
          yield* offer("held");
          assert.equal(world.offered, 1);
          const { speech } = yield* turn({ callId: "one", action: "start" });
          yield* turn({ callId: "one", action: "utterance", text: "Director, hi", heard: speech });
          yield* offer("sent");
          assert.equal(world.offered, 0);

          yield* work.track(asked("old", "Footer"));
          world.shells.set("old", ended("old", "completed"));
          yield* offer("held");
          assert.equal(world.offered, 1);
          yield* TestClock.setTime(T0 + 25 * 60 * MINUTE);
          yield* offer("sent");
          assert.equal(world.offered, 0);

          yield* work.track({ ...asked("off", "Gallery"), askedAtMs: T0 + 25 * 60 * MINUTE });
          world.shells.set("off", ended("off", "completed", 26 * 60));
          yield* offer("unwanted");
          assert.equal(world.offered, 1);
          yield* offer("sent");
          assert.equal(world.offered, 0);
          assert.isEmpty(world.pushed);
        }),
      ),
    ),
  );

  it.effect("as the kind of news the phone has a switch for", () =>
    run((world) =>
      server(world, ({ work }) =>
        Effect.gen(function* () {
          for (const id of ["approval", "question", "cut"]) yield* work.track(asked(id, id));
          const waiting = (id: string, kind: string) =>
            shell(id, {
              status: "waiting",
              pendingRuntimeRequest: {
                id: RuntimeRequestId.make(id),
                kind,
                createdAt: at(T0 + MINUTE),
              } as unknown as NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>,
            });
          world.shells.set("approval", waiting("approval", "command_approval"));
          world.shells.set("question", waiting("question", "user_input"));
          world.shells.set(
            "cut",
            shell("cut", { status: "interrupted", latestRunCompletedAt: at(T0 + MINUTE) }),
          );
          yield* TestClock.setTime(T0 + 20 * MINUTE);
          yield* work.check;
          assert.sameMembers(
            world.pushed.map(({ threadId, phase }) => `${threadId}: ${phase}`),
            ["approval: waiting_for_approval", "question: waiting_for_input", "cut: failed"],
          );
        }),
      ),
    ),
  );

  it.effect("never for a run that was ahead of it in the thread", () =>
    run((world) =>
      server(world, ({ work }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES ('mine', 'a', 2, 'codex', 'queued', '2027-03-09T15:00:00.000Z', '{}')`;
          yield* work.track({ ...asked("a", "Fix the menu"), runId: RunId.make("mine") });
          world.shells.set("a", ended("a", "completed"));
          yield* work.check;
          assert.isEmpty(world.pushed);
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
          world.shells.set("a", { ...ended("a", "completed", 5), latestRunId: RunId.make("mine") });
          yield* work.check;
          assert.lengthOf(world.pushed, 1);
        }),
      ),
    ),
  );

  it.effect("for an outcome once all its jobs have ended", () =>
    run((world) =>
      server(world, ({ work, store }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { initiativeId } = yield* store.command(
            {
              _tag: "initiative.create",
              title: "New spring gallery",
              outcome: "It is live.",
            } as never,
            "voice",
          );
          yield* work.track({
            callId: "call-0",
            kind: "outcome",
            initiativeId: initiativeId!,
            title: "New spring gallery",
            askedAtMs: T0,
          });
          yield* work.check;
          assert.isEmpty(world.pushed);
          yield* sql`UPDATE director_initiatives SET status = 'done' WHERE id = ${initiativeId!}`;
          yield* work.check;
          yield* work.check;
          assert.deepEqual(bodies(world), [
            "The outcome you asked for, New spring gallery, is done.",
          ]);
        }),
      ),
    ),
  );
});

describe("results on the next call", () => {
  /** Work that has ended, oldest first. */
  const finished = (
    world: World,
    work: VoiceWorkReports.VoiceWorkReports["Service"],
    names: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      for (const name of names) {
        yield* work.track(asked(name, name));
        world.shells.set(name, ended(name, "completed"));
        yield* work.check;
        yield* TestClock.adjust("1 second");
      }
    });
  const said = (name: string) => `The job you asked for, ${name}, is done.`;

  it.effect("are said once, on whichever device calls first", () =>
    run((world) =>
      server(world, ({ work, turn }) =>
        Effect.gen(function* () {
          yield* finished(world, work, ["Menu"]);
          const first = yield* turn({ callId: "phone", action: "start" });
          assert.include(first.speech, said("Menu"));
          // Said on the phone right now, so the computer does not say it as well.
          const other = yield* turn({ callId: "computer", action: "start" });
          assert.notInclude(other.speech, "Menu");
          yield* turn({
            callId: "phone",
            action: "utterance",
            text: "Director, what's next?",
            heard: first.speech,
          });
          yield* turn({ callId: "phone", action: "end" });
          const later = yield* turn({ callId: "later", action: "start" });
          assert.notInclude(later.speech, "Menu");
        }),
      ),
    ),
  );

  it.effect("are said again when the greeting was cut off before them, even after a restart", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* server(world, ({ work, turn }) =>
          Effect.gen(function* () {
            yield* finished(world, work, ["Menu"]);
            yield* turn({ callId: "one", action: "start" });
            yield* turn({
              callId: "one",
              action: "utterance",
              text: "Director, what's next?",
              heard: "Hey, Director here. The job you",
            });
            yield* turn({ callId: "one", action: "end" });
            // Hung up at once.
            assert.include((yield* turn({ callId: "two", action: "start" })).speech, said("Menu"));
            yield* turn({ callId: "two", action: "end" });
          }),
        );
        yield* server(world, ({ turn }) =>
          Effect.gen(function* () {
            const again = yield* turn({ callId: "three", action: "start" });
            assert.include(again.speech, said("Menu"));
          }),
        );
        assert.lengthOf(world.pushed, 1);
      }),
    ),
  );

  it.effect("are said again when nothing shows that they were ever played", () =>
    run((world) =>
      server(world, ({ work, turn, noteSpoken }) =>
        Effect.gen(function* () {
          yield* finished(world, work, ["Menu"]);
          const start = (callId: string) => turn({ callId, action: "start" });
          // The app died after the greeting was sent off: no sound, no turn, no hang-up.
          assert.include((yield* start("died")).speech, said("Menu"));
          yield* TestClock.adjust("3 minutes");
          assert.include((yield* start("silent")).speech, said("Menu"));
          // The voice failed.
          noteSpoken("silent", "", true, T0, "x");
          yield* TestClock.adjust("3 minutes");
          assert.include((yield* start("ended")).speech, said("Menu"));
          yield* TestClock.adjust("3 minutes");
          yield* turn({ callId: "ended", action: "end" });
          const { speech } = yield* start("heard");
          assert.include(speech, said("Menu"));
          // Played to the end with someone still there, and nothing said after it.
          noteSpoken("heard", speech, false, T0 + 10 * MINUTE);
          yield* TestClock.adjust("5 minutes");
          assert.notInclude((yield* start("later")).speech, "Menu");
        }),
      ),
    ),
  );

  it.effect("count as told once the person goes on with the call, however late", () =>
    run((world) =>
      server(world, ({ work, turn }) =>
        Effect.gen(function* () {
          yield* finished(world, work, ["Menu"]);
          yield* turn({ callId: "one", action: "start" });
          yield* TestClock.adjust("3 minutes");
          yield* turn({ callId: "one", action: "utterance", text: "Director, what's next?" });
          yield* turn({ callId: "one", action: "end" });
          assert.notInclude((yield* turn({ callId: "two", action: "start" })).speech, "Menu");
        }),
      ),
    ),
  );

  it.effect("are at most two in the greeting, and the rest on request", () =>
    run((world) =>
      server(world, ({ work, turn }) =>
        Effect.gen(function* () {
          yield* finished(world, work, ["Menu", "Footer", "Gallery"]);
          const { speech } = yield* turn({ callId: "one", action: "start" });
          assert.include(speech, said("Gallery"));
          assert.include(speech, said("Footer"));
          assert.notInclude(speech, "Menu");
          assert.include(speech, "One more thing you asked for has news.");
          const rest = yield* turn({
            callId: "one",
            action: "utterance",
            text: "What else finished?",
            heard: speech,
          });
          assert.equal(rest.speech, said("Menu"));
          yield* turn({
            callId: "one",
            action: "utterance",
            text: "Director, what's next?",
            heard: rest.speech,
          });
          yield* turn({ callId: "one", action: "end" });
          const next = yield* turn({ callId: "two", action: "start" });
          assert.notMatch(next.speech, /Menu|Footer|Gallery|you asked for/);
        }),
      ),
    ),
  );

  it.effect("start with the one that was tapped; an unknown or told one starts as usual", () =>
    run((world) =>
      server(world, ({ work, turn }) =>
        Effect.gen(function* () {
          const usual = (yield* turn({ callId: "zero", action: "start" })).speech;
          for (const topicId of ["nothing-like-it", "work:gone"])
            assert.equal((yield* turn({ callId: "zero", action: "start", topicId })).speech, usual);
          yield* finished(world, work, ["Menu", "Footer", "Gallery"]);
          const menu = world.pushed[0]!.topicId!;
          const { speech } = yield* turn({ callId: "one", action: "start", topicId: menu });
          assert.isAbove(speech.indexOf(said("Menu")), -1);
          assert.isBelow(speech.indexOf(said("Menu")), speech.indexOf(said("Gallery")));
          yield* turn({ callId: "one", action: "utterance", text: "Director, hi", heard: speech });
          yield* turn({ callId: "one", action: "end" });
          const told = yield* turn({ callId: "two", action: "start", topicId: menu });
          assert.notInclude(told.speech, "Menu");
          assert.include(told.speech, said("Footer"));
        }),
      ),
    ),
  );
});

describe("with the switch off", () => {
  it.effect("nothing is recorded, sent or said, and a topic changes nothing", () =>
    run((world) =>
      server(
        world,
        ({ work, turn }) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const usual = (yield* turn({ callId: "zero", action: "start" })).speech;
            yield* work.track(asked("a", "Menu"));
            world.shells.set("a", ended("a", "completed"));
            yield* work.check;
            assert.isEmpty(yield* sql`SELECT id FROM director_voice_work`);
            assert.isEmpty(world.pushed);
            const start = yield* turn({ callId: "one", action: "start", topicId: "work:a" });
            assert.equal(start.speech, usual);
            assert.isNull(start.tool);
          }),
        { on: false },
      ),
    ),
  );
});

describe("a draft asked for on a call", () => {
  const writer: WorkspaceAgent = {
    profile: {
      id: "writer",
      name: "Writer",
      description: "",
      instructions: "",
      color: "#ffffff",
      pinned: false,
      projectKey: "",
      runtimeMode: "inherit",
      modelSelection: null,
    },
    revision: 0,
    archive: null,
    recovery: { disposition: "ready", summary: "", blockers: [], verifiedAt: null, evidence: [] },
    memories: [],
    primaryThreadId: null,
    archivedAt: null,
    updatedAt: "2027-03-09T15:00:00.000Z",
  };
  const draft = (
    world: World,
    end: (
      store: DirectorStore.DirectorStore["Service"],
      itemId: DirectorItemId,
    ) => Effect.Effect<unknown, DirectorBoardError>,
  ) =>
    server(world, ({ store, work, agents }) =>
      Effect.gen(function* () {
        if (!(yield* agents.list).some((entry) => entry.profile.id === "writer"))
          yield* agents.save({ agent: writer, expectedRevision: 0 });
        const itemId = yield* store.createDraft(
          { kind: "email", who: "Jessica", what: "her timeline" },
          "writer",
        );
        yield* work.track({
          ...asked(directorItemThreadId(itemId), "Draft an Email to Jessica"),
          threadId: directorItemThreadId(itemId),
        });
        yield* work.check;
        assert.isEmpty(world.pushed);
        yield* end(store, itemId).pipe(Effect.orDie);
        yield* work.check;
        yield* work.check;
      }),
    );
  const approved = (store: DirectorStore.DirectorStore["Service"], itemId: DirectorItemId) =>
    store.command({ _tag: "item.answer", itemId, decision: "approve" }, "owner");

  it.effect("is told as ready and not sent", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* draft(world, (store, itemId) =>
          approved(store, itemId).pipe(
            Effect.andThen(
              store.escalate({
                itemId,
                question: "The draft is ready.\nhttps://mail.example.com/drafts/42",
                kind: "confirm_done",
                actor: "kernel",
              }),
            ),
          ),
        );
        assert.deepEqual(bodies(world), [
          "The draft you asked for, Draft an Email to Jessica, is ready, and it was not sent. Its card has the link.",
        ]);
      }),
    ),
  );

  it.effect("is told as needing an answer, with the reason on its card", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* draft(world, (store, itemId) =>
          approved(store, itemId).pipe(
            Effect.andThen(
              store.escalate({
                itemId,
                question: "Messages to Jessica are on hold.",
                kind: "run_again",
                actor: "kernel",
              }),
            ),
          ),
        );
        assert.deepEqual(bodies(world), [
          "The draft you asked for, Draft an Email to Jessica, needs your answer. Its card says why.",
        ]);
      }),
    ),
  );

  it.effect("tells nothing while it waits, runs, or was turned down on screen", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* draft(world, approved);
        yield* draft(world, (store, itemId) =>
          store.command({ _tag: "item.cancel", itemId }, "owner"),
        );
        assert.isEmpty(world.pushed);
      }),
    ),
  );
});
