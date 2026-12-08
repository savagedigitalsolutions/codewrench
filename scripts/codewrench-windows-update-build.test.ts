import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, expect, vi } from "vite-plus/test";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { CODEWRENCH_WINDOWS_UPDATE_FEED } from "./lib/codewrench-update-policy.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.effect("packages the Windows public update feed without requiring Mac signing", () =>
  Effect.gen(function* () {
    vi.stubEnv("WORKBENCH_PREVIEW_BUILD", "1");
    vi.stubEnv("CODEWRENCH_UPDATE_FEED_URL", CODEWRENCH_WINDOWS_UPDATE_FEED);
    vi.resetModules();
    const { createBuildConfig } = yield* Effect.promise(
      () => import("./build-desktop-artifact.ts"),
    );
    const config = yield* createBuildConfig("win", "nsis", "0.0.48", false, false, undefined);
    expect(config.publish).toEqual([
      {
        provider: "generic",
        url: CODEWRENCH_WINDOWS_UPDATE_FEED,
        channel: "latest",
      },
    ]);
    expect(config.forceCodeSigning).not.toBe(true);
    expect(config.productName).toBe("CodeWrench");
  }).pipe(
    Effect.provide(
      Layer.merge(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })), NodeServices.layer),
    ),
  ),
);
