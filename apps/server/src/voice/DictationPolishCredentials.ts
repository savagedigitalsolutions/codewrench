import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";

export interface PolishCredentials {
  readonly provider: "openrouter" | "gemini";
  readonly key: Redacted.Redacted<string>;
  readonly model: string;
}
export class DictationPolishCredentials extends Context.Service<
  DictationPolishCredentials,
  {
    readonly read: Effect.Effect<PolishCredentials | null>;
  }
>()("t3/voice/DictationPolishCredentials") {}
const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return DictationPolishCredentials.of({
    read: Effect.gen(function* () {
      const config = yield* settings.getSettings;
      const environments: Array<Record<string, string | undefined>> = Object.values(
        config.providerInstances,
      ).map((instance) =>
        Object.fromEntries((instance.environment ?? []).map((v) => [v.name, v.value])),
      );
      environments.push(process.env);
      const preferred = process.env.CODEWRENCH_DICTATION_PROVIDER;
      for (const provider of preferred === "gemini"
        ? (["gemini"] as const)
        : preferred === "openrouter"
          ? (["openrouter"] as const)
          : (["openrouter", "gemini"] as const)) {
        let key = environments
          .map((env) =>
            provider === "gemini"
              ? env.GEMINI_API_KEY || env.GOOGLE_API_KEY
              : env.OPENROUTER_API_KEY ||
                (env.ANTHROPIC_BASE_URL?.startsWith("https://openrouter.ai/")
                  ? env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY
                  : undefined),
          )
          .find(Boolean);
        if (!key && provider === "openrouter") {
          for (const name of ["workbench-jev-openrouter", "workbench-campaign-openrouter-key"]) {
            const stored = yield* secrets.get(name);
            if (Option.isSome(stored)) {
              key = new TextDecoder().decode(stored.value);
              break;
            }
          }
        }
        if (key?.trim())
          return {
            provider,
            key: Redacted.make(key.trim()),
            model:
              process.env.CODEWRENCH_DICTATION_MODEL?.trim() ||
              (provider === "gemini" ? "gemini-2.5-flash-lite" : "google/gemini-2.5-flash-lite"),
          };
      }
      return null;
    }).pipe(Effect.orElseSucceed(() => null)),
  });
});
export const layer = Layer.effect(DictationPolishCredentials, make);
