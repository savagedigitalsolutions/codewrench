import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Quota from "../provider/ProviderQuotaStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { offersDirectorModel, placementCapacity } from "./AccountPlacement.ts";

const model = "gemini-4-neon";
const checkedAt = "2026-12-20T10:00:00Z";
const neon: ServerProvider = {
  instanceId: ProviderInstanceId.make("agy"),
  driver: ProviderDriverKind.make("antigravity"),
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated", type: "oauth-personal" },
  version: null,
  checkedAt,
  slashCommands: [],
  skills: [],
  models: [{ slug: model, name: "Neon", isCustom: false, capabilities: null }],
  usageLimits: {
    checkedAt,
    windows: [
      { kind: "weekly", id: "gemini-week", label: "Gemini", usedPercent: 12 },
      { kind: "weekly", id: "3p-week", label: "Third party", usedPercent: 100 },
    ],
  },
};
const localProvider: ServerProvider = {
  ...neon,
  instanceId: ProviderInstanceId.make("local"),
  driver: ProviderDriverKind.make("claudeAgent"),
  auth: { status: "authenticated" },
  models: [{ slug: "qwen4-35b-a3b-think", name: "Qwen4", isCustom: false, capabilities: null }],
  usageLimits: undefined,
};
const claude2Provider: ServerProvider = {
  ...neon,
  instanceId: ProviderInstanceId.make("claude-2"),
  driver: ProviderDriverKind.make("claudeAgent"),
  auth: { status: "authenticated", type: "oauth" },
  models: [{ slug: "claude-sonnet-5-5", name: "Sonnet", isCustom: false, capabilities: null }],
};
const codexProvider: ServerProvider = {
  ...neon,
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  auth: { status: "authenticated", type: "chatgpt" },
  models: [{ slug: "gpt-6.3-astra", name: "Astra", isCustom: false, capabilities: null }],
  usageLimits: undefined,
};
const settings = { providerInstances: {}, autoPilotAccounts: {} };
describe("Director provider eligibility", () => {
  it("rejects metered auth, disabled or removed instances and paid overrides even with a ready snapshot", () => {
    expect(offersDirectorModel(neon, settings, model)).toBe(true);
    for (const type of [
      "apiKey",
      "api_key",
      "bedrock",
      "vertex",
      "agent-platform",
      "oauth-business",
      "gemini-api-key",
    ]) {
      expect(
        offersDirectorModel({ ...neon, auth: { status: "authenticated", type } }, settings, model),
      ).toBe(false);
    }
    for (const override of [{ enabled: false }, { removed: true }]) {
      expect(
        offersDirectorModel(
          neon,
          {
            ...settings,
            providerInstances: { [neon.instanceId]: { driver: neon.driver, ...override } },
          },
          model,
        ),
      ).toBe(false);
    }
    expect(
      offersDirectorModel(
        neon,
        { ...settings, autoPilotAccounts: { [neon.instanceId]: { billing: "paid" } } },
        model,
      ),
    ).toBe(false);
  });

  it("allows explicitly configured local, claude-2 and codex accounts when autoPilotAccounts.use is false, while gating automatic placement opt-in", () => {
    const manualPoolSettings = {
      providerInstances: {
        [localProvider.instanceId]: {
          driver: localProvider.driver,
          enabled: true,
          environment: [
            { name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:8080", sensitive: false },
          ],
        },
        [claude2Provider.instanceId]: { driver: claude2Provider.driver, enabled: true },
        [codexProvider.instanceId]: { driver: codexProvider.driver, enabled: true },
      },
      autoPilotAccounts: {
        [localProvider.instanceId]: { use: false },
        [claude2Provider.instanceId]: { use: false },
        [codexProvider.instanceId]: { use: false },
      },
    };
    expect(offersDirectorModel(localProvider, manualPoolSettings, "qwen4-35b-a3b-think")).toBe(
      true,
    );
    expect(offersDirectorModel(claude2Provider, manualPoolSettings, "claude-sonnet-5-5")).toBe(
      true,
    );
    expect(offersDirectorModel(codexProvider, manualPoolSettings, "gpt-6.3-astra")).toBe(true);

    // Unsolicited automatic placement still respects autoPilotAccounts[id].use === false.
    expect(
      offersDirectorModel(localProvider, manualPoolSettings, "qwen4-35b-a3b-think", {
        requireAutoPilotOptIn: true,
      }),
    ).toBe(false);
    expect(
      offersDirectorModel(claude2Provider, manualPoolSettings, "claude-sonnet-5-5", {
        requireAutoPilotOptIn: true,
      }),
    ).toBe(false);
    expect(
      offersDirectorModel(codexProvider, manualPoolSettings, "gpt-6.3-astra", {
        requireAutoPilotOptIn: true,
      }),
    ).toBe(false);

    // Default omitted autoPilotAccounts.local is eligible for explicit Director routes
    // (free local endpoint), but opted OUT for unsolicited automatic placement.
    const defaultLocalSettings = {
      ...manualPoolSettings,
      autoPilotAccounts: {},
    };
    expect(offersDirectorModel(localProvider, defaultLocalSettings, "qwen4-35b-a3b-think")).toBe(
      true,
    );
    expect(
      offersDirectorModel(localProvider, defaultLocalSettings, "qwen4-35b-a3b-think", {
        requireAutoPilotOptIn: true,
      }),
    ).toBe(false);

    // Paid overrides and disabled instances remain rejected even without requireAutoPilotOptIn.
    expect(
      offersDirectorModel(
        localProvider,
        {
          ...manualPoolSettings,
          autoPilotAccounts: {
            ...manualPoolSettings.autoPilotAccounts,
            [localProvider.instanceId]: { use: false, billing: "paid" },
          },
        },
        "qwen4-35b-a3b-think",
      ),
    ).toBe(false);
    expect(
      offersDirectorModel(
        codexProvider,
        {
          ...manualPoolSettings,
          providerInstances: {
            ...manualPoolSettings.providerInstances,
            [codexProvider.instanceId]: { driver: codexProvider.driver, enabled: false },
          },
        },
        "gpt-6.3-astra",
      ),
    ).toBe(false);
  });

  it("requires a local endpoint before trusting the local account name", () => {
    const local = {
      ...neon,
      instanceId: ProviderInstanceId.make("local"),
      driver: ProviderDriverKind.make("claudeAgent"),
    };
    expect(offersDirectorModel(local, settings, model)).toBe(false);
    expect(
      offersDirectorModel(
        local,
        {
          providerInstances: {
            [local.instanceId]: {
              driver: local.driver,
              enabled: true,
              environment: [
                { name: "ANTHROPIC_BASE_URL", value: "https://api.example.com", sensitive: false },
              ],
            },
          },
          autoPilotAccounts: { [local.instanceId]: { use: false } },
        },
        model,
      ),
    ).toBe(false);
  });

  it.effect(
    "only trusts fresh placement readings and respects stored model holds and failed hold checks",
    () =>
      Effect.gen(function* () {
        const current = yield* (yield* ServerSettingsService).getSettings;
        for (const scope of ["gemini", "antigravity:3p", "failed"]) {
          const quota = Option.some({
            inspect: () =>
              scope === "failed"
                ? Effect.fail(new Quota.ProviderQuotaError({ cause: "unavailable" }))
                : Effect.succeed({ blocked: true, resetAt: null, scope: [scope] }),
          });
          const capacity = yield* placementCapacity([neon], current, Date.parse(checkedAt), quota);
          expect(capacity.offers("agy", model)).toBe(scope === "antigravity:3p");
          expect(capacity.meterFor("agy", model)?.usedPercent).toBe(12);
        }
        const stale = yield* placementCapacity(
          [neon],
          current,
          Date.parse(checkedAt) + 3_600_000,
          Option.none(),
        );
        expect(stale.meterFor("agy", model)?.usedPercent).toBeNull();
      }).pipe(Effect.provide(ServerSettingsService.layerTest())),
  );
});
