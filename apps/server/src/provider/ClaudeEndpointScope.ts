import type { CustomModelSetting, ServerProvider } from "@t3tools/contracts";
import { readCustomModelEntries } from "@t3tools/shared/model";

const ANTHROPIC_API_HOST = "api.anthropic.com";

const PRIVATE_HOST =
  /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|host\.docker\.internal)$/i;

/**
 * True when `ANTHROPIC_BASE_URL` points somewhere other than Anthropic's own
 * API (a LiteLLM gateway, a proxy, a local server). An unset, blank, or
 * unparseable value counts as Anthropic's API.
 */
export function claudeUsesCustomEndpoint(environment: NodeJS.ProcessEnv): boolean {
  const raw = environment.ANTHROPIC_BASE_URL?.trim();
  if (!raw) return false;
  try {
    return new URL(raw).hostname.toLowerCase() !== ANTHROPIC_API_HOST;
  } catch {
    return false;
  }
}

/**
 * True when `ANTHROPIC_BASE_URL` points at this machine or this network: a local model server,
 * a LiteLLM gateway on the host. Those requests cost nothing per token.
 */
export function claudeEndpointHostIsLocal(environment: NodeJS.ProcessEnv): boolean {
  const raw = environment.ANTHROPIC_BASE_URL?.trim();
  if (!raw) return false;
  try {
    return PRIVATE_HOST.test(new URL(raw).hostname);
  } catch {
    return false;
  }
}

/**
 * True when the CLI's `auto` permission mode costs money on this endpoint. Auto mode asks a model
 * whether each action is safe, and on an endpoint that is not Anthropic's own that request is
 * billed like any other: one classifier call per turn, at that endpoint's prices. A local endpoint
 * still makes the call, but on this machine, so it is left alone.
 */
export function claudeEndpointBillsAutoMode(environment: NodeJS.ProcessEnv): boolean {
  // `claudeUsesCustomEndpoint` has already parsed the value, so the URL here is known good.
  return claudeUsesCustomEndpoint(environment) && !claudeEndpointHostIsLocal(environment);
}

/**
 * A Claude instance on a different endpoint can only serve what that endpoint
 * serves, which the owner declares as custom models. With at least one custom
 * model the instance lists only those; with none it keeps the built-ins so the
 * list never goes empty.
 */
export function claudeInstanceListsOnlyCustomModels(input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly customModels: ReadonlyArray<CustomModelSetting>;
}): boolean {
  return (
    claudeUsesCustomEndpoint(input.environment) &&
    readCustomModelEntries(input.customModels).length > 0
  );
}

/**
 * A snapshot whose models are all custom came from the scoped list above (an
 * ordinary Claude snapshot always carries the built-ins). Merging a previous
 * or cached snapshot must not bring its built-ins back.
 */
export function isCustomOnlyClaudeModelList(
  driver: string,
  models: ReadonlyArray<ServerProvider["models"][number]>,
): boolean {
  return driver === "claudeAgent" && models.length > 0 && models.every((model) => model.isCustom);
}
