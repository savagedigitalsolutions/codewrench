import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import type { DesktopIpcInvokeEvent } from "../DesktopIpc.ts";
import { invokeHostControl } from "./hostControl.ts";

vi.mock("electron", () => ({}));

const MAIN = 7;
const input = {
  environmentId: EnvironmentId.make("home"),
  request: {
    protocolVersion: 1,
    requestId: "request-1",
    requester: { threadId: ThreadId.make("thread-1"), label: "Thread" },
    action: { _tag: "list_apps" },
    timeoutMs: 5_000,
  },
} as unknown as Parameters<typeof invokeHostControl.handler>[0];

/** What a page hears. This computer has no helper, so getting past the door also ends in a refusal. */
const heardBy = (
  event: DesktopIpcInvokeEvent | undefined,
  isDevelopment = false,
): Effect.Effect<string> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return yield* invokeHostControl.handler(input, event as never).pipe(
      Effect.match({ onFailure: (error) => String(error.message), onSuccess: () => "answered" }),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ElectronWindow.ElectronWindow, {
            currentMainOrFirst: Effect.succeed(
              Option.some({ webContents: { id: MAIN } } as unknown as Electron.BrowserWindow),
            ),
          }),
          Layer.succeed(
            DesktopEnvironment.DesktopEnvironment,
            DesktopEnvironment.DesktopEnvironment.of({
              platform: "linux",
              isDevelopment,
              path,
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          ),
          // Nothing past the door runs on a computer without a helper.
        ) as unknown as Layer.Layer<Effect.Services<ReturnType<typeof invokeHostControl.handler>>>,
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

describe("who may drive this computer", () => {
  const page = (url: string, parent: unknown = null, id = MAIN): DesktopIpcInvokeEvent => ({
    sender: { id },
    senderFrame: { url, parent },
  });

  it.effect("listens to the app's own page in the main window", () =>
    Effect.gen(function* () {
      const past = "This computer cannot be controlled.";
      assert.strictEqual(yield* heardBy(page("t3code://app/#/home/thread-1")), past);
      assert.strictEqual(yield* heardBy(page("t3code-dev://app/"), true), past);
    }),
  );

  it.effect("refuses a frame inside the page, another origin and another window", () =>
    Effect.gen(function* () {
      for (const event of [
        page("t3code://app/", {}),
        page("https://example.com/"),
        page("t3code://app.example.com/"),
        page("t3code-dev://app/"),
        page("t3code://app/", null, MAIN + 1),
        { sender: { id: MAIN }, senderFrame: null },
        { sender: { id: MAIN } },
        undefined,
      ])
        assert.match(yield* heardBy(event), /^Only the main CodeWrench window/u);
    }),
  );
});
