import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";
import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import { ElectronWindow } from "../../electron/ElectronWindow.ts";
import { callSpeechMethods } from "./callSpeech.ts";

vi.mock("electron", () => ({}));

const owner = { id: 7, isDestroyed: () => false };
const main = { webContents: owner } as Electron.BrowserWindow;
const trusted = { sender: { id: 7 }, senderFrame: { url: "t3code://app/#/thread", parent: null } };
const layer = (platform: NodeJS.Platform, present = true) =>
  Layer.mergeAll(
    Layer.mock(ElectronWindow)({ main: Effect.succeedSome(main) }),
    Layer.succeed(DesktopEnvironment, {
      isDevelopment: false,
      isPackaged: true,
      resourcesPath: "/resources",
      path: { join: (...parts: string[]) => parts.join("/") } as Path.Path,
      platform,
    } as DesktopEnvironment["Service"]),
    FileSystem.layerNoop({ exists: () => Effect.succeed(present) }),
  );

function setup() {
  const speech = {
    start: vi.fn(async () => "id"),
    append: vi.fn(() => "hello"),
    finish: vi.fn(async () => "hello world"),
    cancel: vi.fn(),
    dispose: vi.fn(),
  };
  return { speech, ...callSpeechMethods(speech) };
}

it.effect("limits every operation to the main app renderer and top-level frame", () =>
  Effect.gen(function* () {
    const { start, append, finish, cancel, speech } = setup();
    const input = { sessionId: "id", pcm: new Uint8Array(4) };
    for (const event of [
      undefined,
      { sender: { id: 7 }, senderFrame: null },
      { ...trusted, sender: { id: 9 } },
      { ...trusted, senderFrame: { ...trusted.senderFrame, parent: {} } },
      { ...trusted, senderFrame: { url: "t3code://app.evil/", parent: null } },
      { ...trusted, senderFrame: { url: "https://example.org/", parent: null } },
    ]) {
      assert.equal((yield* Effect.result(start.handler(undefined, event)))._tag, "Failure");
      assert.equal((yield* Effect.result(append.handler(input, event)))._tag, "Failure");
      assert.equal((yield* Effect.result(finish.handler("id", event)))._tag, "Failure");
      assert.equal((yield* Effect.result(cancel.handler("id", event)))._tag, "Failure");
    }
    for (const method of Object.values(speech)) assert.equal(method.mock.calls.length, 0);
  }).pipe(Effect.provide(layer("darwin"))),
);

it.effect("accepts PCM from the main window and declines malformed audio", () =>
  Effect.gen(function* () {
    const { start, append, finish, speech } = setup();
    assert.equal(yield* start.handler(undefined, trusted), "id");
    assert.deepEqual(speech.start.mock.calls[0], [
      owner,
      "/resources/mac-speech/codewrench-speech",
    ]);
    const invalid = yield* Effect.result(
      append.handler({ sessionId: "id", pcm: "not bytes" }, trusted),
    );
    assert.equal(invalid._tag, "Failure");
    assert.equal(speech.append.mock.calls.length, 0);
    const pcm = new Uint8Array([0, 128]);
    assert.equal(yield* append.handler({ sessionId: "id", pcm }, trusted), "hello");
    assert.deepEqual(speech.append.mock.calls[0], [owner, "id", pcm]);
    assert.equal(yield* finish.handler("id", trusted), "hello world");
  }).pipe(Effect.provide(layer("darwin"))),
);

it.effect("falls back without spawning on unsupported platforms or missing builds", () =>
  Effect.gen(function* () {
    const { start, speech } = setup();
    for (const services of [layer("linux"), layer("darwin", false)]) {
      assert.equal(yield* start.handler(undefined, trusted).pipe(Effect.provide(services)), null);
    }
    assert.equal(speech.start.mock.calls.length, 0);
  }),
);
