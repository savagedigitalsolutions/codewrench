import { it } from "@effect/vitest";
import { afterEach, expect, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";

// Import after setting the compiled constants, just as the packaged app does.
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});
it.effect(
  "pins CodeWrench updates, downloads automatically and installs on quit, never on download",
  () =>
    Effect.gen(function* () {
      vi.stubGlobal("__WORKBENCH_PREVIEW__", true);
      vi.stubGlobal(
        "__CODEWRENCH_UPDATE_FEED_URL__",
        "https://github.com/support318/codewrench-mac-downloads/releases/latest/download/",
      );
      vi.resetModules();
      const { makeHarness, flushCallbacks } = yield* Effect.promise(
        () => import("./updatesTestHarness.ts"),
      );
      const { DesktopUpdates } = yield* Effect.promise(() => import("./DesktopUpdates.ts"));
      const harness = makeHarness({
        env: { T3CODE_DESKTOP_MOCK_UPDATES: "false" },
        appUpdateYml: "provider: github\nowner: upstream\nrepo: t3code\n",
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates;
          yield* updates.configure;
          expect(harness.feedUrls()).toEqual([
            {
              provider: "generic",
              url: "https://github.com/support318/codewrench-mac-downloads/releases/latest/download/",
              channel: "latest",
            },
          ]);
          expect((yield* updates.getState).enabled).toBe(true);
          expect(harness.autoDownload()).toBe(true);
          expect(harness.autoInstallOnAppQuit()).toBe(true);
          expect(harness.allowDowngrade()).toBe(false);
          yield* updates.setChannel("nightly");
          expect(harness.updaterChannel()).toBe("latest");
          harness.emit("update-available", { version: "1.2.4-preview.20261008.61" });
          yield* flushCallbacks;
          harness.emit("update-downloaded", { version: "1.2.4-preview.20261008.61" });
          yield* flushCallbacks;
          expect((yield* updates.getState).status).toBe("downloaded");
          expect(harness.quitAndInstalls()).toBe(0);
          expect(harness.installSteps).toEqual([]);
        }),
      ).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("checks the Windows public feed automatically and downloads full installers", () =>
  Effect.gen(function* () {
    const feed = "https://github.com/support318/codewrench-downloads/releases/latest/download/";
    vi.stubGlobal("__WORKBENCH_PREVIEW__", true);
    vi.stubGlobal("__CODEWRENCH_UPDATE_FEED_URL__", feed);
    vi.resetModules();
    const { makeHarness, flushCallbacks } = yield* Effect.promise(
      () => import("./updatesTestHarness.ts"),
    );
    const { DesktopUpdates } = yield* Effect.promise(() => import("./DesktopUpdates.ts"));
    const harness = makeHarness({
      platform: "win32",
      env: { T3CODE_DESKTOP_MOCK_UPDATES: "false" },
      appUpdateYml: `provider: generic\nurl: ${feed}\nchannel: latest\n`,
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates;
        yield* updates.configure;
        expect((yield* updates.getState).enabled).toBe(true);
        expect(harness.feedUrls()).toEqual([{ provider: "generic", url: feed, channel: "latest" }]);
        expect(harness.autoDownload()).toBe(true);
        expect(harness.disableDifferentialDownload()).toBe(true);
        yield* TestClock.adjust("15 seconds");
        expect(harness.checkCount()).toBe(1);
        harness.emit("update-available", { version: "0.0.49" });
        yield* flushCallbacks;
        harness.emit("update-downloaded", { version: "0.0.49" });
        yield* flushCallbacks;
        expect((yield* updates.getState).status).toBe("downloaded");
        expect(harness.autoInstallOnAppQuit()).toBe(true);
        expect(harness.quitAndInstalls()).toBe(0);
      }),
    ).pipe(Effect.provide(harness.layer));
  }),
);
