import {
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ModelSelection,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { readCustomModelEntries } from "@t3tools/shared/model";

import { resolveEffectivePlannerExecutor } from "../orchestration-v2/PlannerExecutor.ts";

// Assistant jobs use the same local instance as speech. Never search the general
// catalog by name or inherit a text-generation default, agent profile or fallback.
export function voiceDirectorJobModel(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | null,
  hint: string | null | undefined,
  existingThread: boolean,
): ModelSelection | null {
  const id = process.env.CODEWRENCH_VOICE_DIRECTOR_INSTANCE?.trim() ?? "local";
  const entry = Object.entries(settings.providerInstances).find(([key]) => key === id);
  if (!entry) return null;
  const instanceId = ProviderInstanceId.make(entry[0]);
  const instance = entry[1];
  const billing = settings.autoPilotAccounts[instanceId]?.billing;
  if (
    !resolveProviderInstanceEnabled(instance) ||
    instance.driver !== "claudeAgent" ||
    (billing && billing !== "free")
  )
    return null;

  const urls = instance.environment?.filter((variable) => variable.name === "ANTHROPIC_BASE_URL");
  const raw = urls?.length === 1 ? urls[0]?.value.trim() : undefined;
  if (!raw || !/^https?:\/\//i.test(raw) || /[\s\\?#@]/.test(raw)) return null;
  const url = URL.parse(raw);
  if (!url || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) return null;

  const config = instance.config;
  const models = readCustomModelEntries(
    config && typeof config === "object" && "customModels" in config ? config.customModels : null,
  );
  const pin = process.env.CODEWRENCH_VOICE_DIRECTOR_MODEL?.trim();
  const tokens = hint?.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const live = providers?.find((provider) => provider.instanceId === instanceId);
  if (providers && (!live?.enabled || live.driver !== instance.driver || live.status !== "ready")) {
    return null;
  }
  const selected = models.find(({ slug, name }) => {
    if (pin !== undefined && slug !== pin) return false;
    if (live && !live.models.some((model) => model.slug === slug)) return false;
    const terms = new Set(`local ${id} ${slug} ${name}`.toLowerCase().match(/[\p{L}\p{N}]+/gu));
    return tokens.every((token) => terms.has(token));
  });
  if (!selected || (hint?.trim() && !tokens.length)) return null;
  const model = selected.slug;
  const executor = resolveEffectivePlannerExecutor(settings)?.executor;
  if (executor && (executor.instanceId !== instanceId || executor.model !== model)) return null;

  // Recovery can move even a manually selected model to a sibling account.
  // An existing thread may also have a previous automatic routing decision.
  if (
    settings.autoPilotFailover &&
    (!providers ||
      (settings.routingMode === "automatic" &&
        (settings.autoPilotChangeModelChoice || existingThread)) ||
      providers.some(
        (other) =>
          other.instanceId !== instanceId &&
          other.enabled &&
          other.driver === instance.driver &&
          other.models.some((candidate) => candidate.slug === model),
      ))
  )
    return null;
  return { instanceId, model };
}
