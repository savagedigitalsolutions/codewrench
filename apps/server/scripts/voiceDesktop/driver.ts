// @effect-diagnostics nodeBuiltinImport:off - runs in the plain Node process of the desktop test.
/**
 * Says a sentence to a real computer, for the desktop tests in `native/`.
 *
 * A sentence goes in as text and takes the product's own way from there: `readComputerCommand`,
 * `VoiceComputer`, `ComputerPlannerSend`, the server's `HostComputerBroker`, the desktop app's
 * `HostControlController`, and the native helper. Only what a test machine cannot have is replaced:
 *
 * - the network between the server and the desktop app: requests are handed over in this process;
 * - the microphone and the voice in it: every sentence counts as a new recording of the owner, which
 *   comes in the moment its last word is spoken and takes no time to write down;
 * - the Director behind the call: it owns the thread and never answers;
 * - the desktop app's own windows: the computer counts as trusted, as after "Trust This Computer",
 *   and a question that comes up anyway is noted and answered with no.
 *
 * `build.ts` turns this file into one script, because the test machines have no packages.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  HOST_COMPUTER_ASK_FIRST_CAPABILITY,
  HOST_COMPUTER_HANDS_CAPABILITY,
  HOST_COMPUTER_PROTOCOL_VERSION,
  HostComputerDeviceId,
  ThreadId,
  type HostComputerAction,
  type HostComputerOs,
  type HostComputerResult,
  type HostControlAuditEntry,
  type PreviewAutomationHost,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { HandsFiles } from "../../../desktop/src/hostControl/handsFiles.ts";
import { createHostControlController } from "../../../desktop/src/hostControl/HostControlController.ts";
import {
  startHostHelper,
  type HelperChild,
} from "../../../desktop/src/hostControl/HostHelperProcess.ts";
import { ServerEnvironment } from "../../src/environment/ServerEnvironment.ts";
import * as HostComputerBroker from "../../src/mcp/HostComputerBroker.ts";
import { SqlitePersistenceMemory } from "../../src/persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../../src/serverSettings.ts";
import * as ComputerPlannerSend from "../../src/voice/ComputerPlannerSend.ts";
import * as VoiceComputer from "../../src/voice/VoiceComputer.ts";
import * as VoiceConversation from "../../src/voice/VoiceConversation.ts";
import * as VoiceDirectorTools from "../../src/voice/VoiceDirectorTools.ts";
import * as VoiceLock from "../../src/voice/VoiceLock.ts";

export interface VoiceOptions {
  readonly os: HostComputerOs;
  /** The native helper that is under test. */
  readonly helperPath: string;
  /** Starts something else in its place, for a check without a desktop. */
  readonly spawn?: (path: string) => HelperChild;
}

export interface Said {
  readonly speech: string;
  readonly state: string;
  readonly app: string | null;
}

export interface Sent {
  readonly action: HostComputerAction;
  readonly result: HostComputerResult;
  readonly ms: number;
  /** What the desktop app asked its helper for meanwhile, and the milliseconds each took. */
  readonly helped: ReadonlyArray<string>;
}

export interface Voice {
  /**
   * The answer to a sentence, or null when the words are for the Director. `meanwhile` runs after
   * the recording came in and the window in front was read, before the words come in as a turn.
   */
  readonly say: (text: string, meanwhile?: () => Promise<void>) => Promise<Said | null>;
  /** Everything the desktop app was asked for, in order, with its answer. */
  readonly sent: ReadonlyArray<Sent>;
  /** The looks at the window in front when a recording came in, which `sent` leaves out. */
  readonly looks: ReadonlyArray<Sent>;
  /** Questions the desktop app put on the screen. */
  readonly questions: ReadonlyArray<string>;
  /**
   * The answer to the next question about keys, or about leaving a filled-in page. Every other
   * question is answered with no.
   */
  readonly answerNext: (allow: boolean) => void;
  /** Whether the desktop app still has a session open. */
  readonly inSession: () => boolean;
  readonly close: () => Promise<void>;
}

const environmentId = EnvironmentId.make("environment-voice-test");
const deviceId = HostComputerDeviceId.make("device-voice-test");
/** How long a sentence takes to say, unless the one before it was answered later than that. */
const SPEECH_MS = 1_000;
const director = { directorThreadId: ThreadId.make("thread-director"), directorName: "Director" };
let calls = 0;

/** One call with the Director from this computer, with its own server and desktop app. */
export async function startVoice(options: VoiceOptions): Promise<Voice> {
  const callId = `call-voice-test-${++calls}`;
  const sent: Sent[] = [];
  const looks: Sent[] = [];
  const questions: string[] = [];
  const helped: string[] = [];
  let nextAnswer = false;
  let recordings = 0;
  let answeredAt = Number.NEGATIVE_INFINITY;
  let looked: () => void = () => undefined;
  let audited: (entries: ReadonlyArray<HostControlAuditEntry>) => void = () => undefined;

  const controller = createHostControlController({
    os: options.os,
    trusted: () => true,
    ownPids: [process.pid],
    files: new HandsFiles({
      scope: () => ({ platform: options.os === "mac" ? "darwin" : "win32", roots: [] }),
      trash: () => Promise.reject(new Error("A spoken command never deletes a file.")),
    }),
    ui: {
      askApproval: async ({ apps }) => {
        questions.push(`may it use ${JSON.stringify(apps)}`);
        return { allowed: false, allowTerminals: false };
      },
      askConfirm: async (request) => {
        const { signal: _, ...asked } = request;
        questions.push(`may it do ${JSON.stringify(asked)}`);
        const allow = nextAnswer && (asked.kind === "asked" || asked.kind === "discard");
        nextAnswer = false;
        return allow;
      },
      showBanner: () => undefined,
      hideBanner: () => undefined,
      showTrustNotSaved: () => undefined,
      showPermissionHelp: (missing) => void questions.push(`permission for ${missing.join(", ")}`),
    },
    onAudit: (_environment, entries) => audited(entries),
    startHelper: async (callbacks) => {
      const helper = await startHostHelper({
        path: options.helperPath,
        ...(options.spawn ? { spawn: options.spawn } : {}),
        ...callbacks,
      });
      return {
        ...helper,
        request: async (request, timeoutMs) => {
          const from = performance.now();
          try {
            return await helper.request(request, timeoutMs);
          } finally {
            helped.push(`${request.op} ${Math.round(performance.now() - from)}`);
          }
        },
      };
    },
  });

  const settings = ServerSettingsService.layerTest({
    director2: {
      voiceComputer: true,
      voiceDirectorCall: true,
      voiceDirectorConversation: true,
      hostControlMac: true,
      hostControlWindows: true,
    },
  });

  // What `ws.ts` and the desktop app's renderer do between them, without the wire.
  const connected = Layer.effectDiscard(
    Effect.gen(function* () {
      const broker = yield* HostComputerBroker.HostComputerBroker;
      const hands = yield* Effect.promise(() => controller.canUseHands());
      const host: PreviewAutomationHost = {
        clientId: `client-${callId}`,
        environmentId,
        hostComputer: {
          deviceId,
          deviceName: "This Computer",
          os: options.os,
          protocol: HOST_COMPUTER_PROTOCOL_VERSION,
          capabilities: [
            HOST_COMPUTER_ASK_FIRST_CAPABILITY,
            ...(hands ? [HOST_COMPUTER_HANDS_CAPABILITY] : []),
          ],
        },
      };
      const lines = yield* Queue.unbounded<ReadonlyArray<HostControlAuditEntry>>();
      audited = (entries) => void Queue.offerUnsafe(lines, entries);
      let connectionId = "";
      yield* (yield* broker.connect(host)).pipe(
        // Side by side, because a stop has to overtake the typing.
        Stream.mapEffect(
          (event) =>
            Effect.gen(function* () {
              connectionId = event.connectionId;
              const from = performance.now();
              const earlier = helped.length;
              const reply = yield* Effect.promise(() =>
                controller.handle(environmentId, event.request),
              );
              (event.request.frontWindow ? looks : sent).push({
                action: event.request.action,
                result: reply.result,
                ms: Math.round(performance.now() - from),
                helped: helped.slice(earlier),
              });
              yield* broker.respond({
                clientId: host.clientId,
                connectionId: event.connectionId,
                requestId: event.request.requestId,
                ok: true,
                result: reply,
              });
              if (event.request.frontWindow) looked();
            }),
          { concurrency: "unbounded" },
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* Queue.take(lines).pipe(
        Effect.flatMap((entries) =>
          broker.recordAudit({
            clientId: host.clientId,
            environmentId,
            connectionId,
            focused: true,
            hostComputerAudit: [...entries],
          }),
        ),
        Effect.forever,
        Effect.forkScoped,
      );
      while ((yield* broker.listDevices(environmentId)).length === 0) yield* Effect.yieldNow;
    }),
  );

  const runtime = ManagedRuntime.make(
    VoiceComputer.layer.pipe(
      Layer.provide(ComputerPlannerSend.layer),
      Layer.provide(connected),
      Layer.provide(HostComputerBroker.layer),
      Layer.provide(SqlitePersistenceMemory),
      Layer.provide(
        Layer.succeed(VoiceDirectorTools.VoiceDirectorTools, {
          turn: () => Effect.die("The Director has no part in this."),
          director: Effect.succeed(director),
          interject: () => Effect.succeed({ ...director, take: () => true }),
          owe: () => undefined,
        }),
      ),
      Layer.provide(
        Layer.mock(VoiceLock.VoiceLock)({
          whoSaid: () =>
            Effect.sync(() => ({ by: "owner" as const, recording: ++recordings, used: false })),
          useWords: () => Effect.void,
        }),
      ),
      Layer.provide(
        Layer.mock(VoiceConversation.VoiceConversation)({
          wordsOfAnyone: () => Effect.succeed(""),
        }),
      ),
      Layer.provide(
        Layer.succeed(ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("Nobody asks for this."),
        }),
      ),
      Layer.provide(settings),
      Layer.provide(NodeServices.layer),
      // The test prints its own lines, with the time each request took.
      Layer.provideMerge(Logger.layer([], { mergeWithExisting: false })),
    ),
  );

  const close = async () => {
    await runtime.dispose();
    controller.close();
  };
  try {
    await runtime.context();
  } catch (error) {
    await close();
    throw error;
  }

  return {
    say: (text, meanwhile) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const computer = yield* VoiceComputer.VoiceComputer;
          const endedAt = performance.now();
          const speechMs = Math.round(Math.min(SPEECH_MS, endedAt - answeredAt));
          const look = new Promise<void>((resolve) => void (looked = resolve));
          yield* computer.audioArrived({ isOwner: true });
          if (meanwhile) {
            yield* Effect.promise(() => look).pipe(Effect.timeout("5 seconds"));
            yield* Effect.promise(meanwhile);
          }
          // Never 0, which is what a client sends that did not measure anything.
          const sinceMs = Math.max(1, Math.round(performance.now() - endedAt));
          const reply = yield* computer.hear({
            turn: { callId, action: "utterance", text, deviceId },
            isOwner: true,
            timing: { speechMs, transcriptReadyMs: sinceMs, requestSentMs: sinceMs },
          });
          if (reply === null) return null;
          const { speech, computer: step } = yield* reply;
          answeredAt = performance.now();
          return { speech, state: step?.state ?? "none", app: step?.app ?? null };
        }),
      ),
    sent,
    looks,
    questions,
    answerNext: (allow) => void (nextAnswer = allow),
    inSession: () => controller.snapshot().state !== "none",
    close,
  };
}
