import { assert, it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ProviderDriverKind,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Credentials from "./DictationPolishCredentials.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";

afterEach(() => vi.unstubAllEnvs());
function layer(
  environment: { name: string; value: string; sensitive: boolean }[],
  secret?: string,
) {
  for (const name of [
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "CODEWRENCH_DICTATION_MODEL",
    "CODEWRENCH_DICTATION_PROVIDER",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
  ])
    vi.stubEnv(name, undefined);
  return Credentials.layer.pipe(
    Layer.provide(
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [ProviderInstanceId.make("configured")]: {
              environment,
              driver: ProviderDriverKind.make("claudeAgent"),
            },
          },
        }),
      }),
    ),
    Layer.provide(
      Layer.mock(Secrets.ServerSecretStore)({
        get: (name) =>
          Effect.succeed(
            secret && name === "workbench-jev-openrouter"
              ? Option.some(new TextEncoder().encode(secret))
              : Option.none(),
          ),
      }),
    ),
  );
}
it.effect("reuses configured Gemini key and defaults to Flash Lite", () => {
  const testLayer = layer([{ name: "GEMINI_API_KEY", value: "configured-key", sensitive: true }]);
  return Effect.gen(function* () {
    const config = yield* (yield* Credentials.DictationPolishCredentials).read;
    assert.equal(config?.provider, "gemini");
    assert.equal(config?.model, "gemini-2.5-flash-lite");
    assert.equal(Redacted.value(config!.key), "configured-key");
  }).pipe(Effect.provide(testLayer));
});
it.effect("reuses OpenRouter secret with server-only model override", () => {
  const testLayer = layer([], "stored-key");
  vi.stubEnv("CODEWRENCH_DICTATION_MODEL", "google/gemini-custom");
  return Effect.gen(function* () {
    const config = yield* (yield* Credentials.DictationPolishCredentials).read;
    assert.equal(config?.provider, "openrouter");
    assert.equal(config?.model, "google/gemini-custom");
    assert.equal(Redacted.value(config!.key), "stored-key");
  }).pipe(Effect.provide(testLayer));
});
it.effect("does not reuse credentials for arbitrary Anthropic hosts", () => {
  const testLayer = layer([
    { name: "ANTHROPIC_BASE_URL", value: "https://example.test/api", sensitive: false },
    { name: "ANTHROPIC_AUTH_TOKEN", value: "wrong-key", sensitive: true },
  ]);
  return Effect.gen(function* () {
    assert.isNull(yield* (yield* Credentials.DictationPolishCredentials).read);
  }).pipe(Effect.provide(testLayer));
});
