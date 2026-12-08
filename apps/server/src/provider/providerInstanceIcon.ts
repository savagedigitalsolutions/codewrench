import type {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceIconId,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";

import { claudeEndpointHostIsLocal, claudeUsesCustomEndpoint } from "./ClaudeEndpointScope.ts";

const LOCAL_HOST_SUFFIX = /\.(?:local|lan|home|internal|ts\.net)$/i;
const LOCAL_NAME_PATTERN = /\b(?:local|ollama|lm\s*studio|vllm|llama\.?cpp|mlx)\b/i;

function environmentToRecord(
  environment: ProviderInstanceEnvironment | undefined,
): NodeJS.ProcessEnv {
  if (!environment || environment.length === 0) return {};
  const record: NodeJS.ProcessEnv = {};
  for (const entry of environment) {
    record[entry.name] = entry.value;
  }
  return record;
}

function parseEndpointHostname(environment: NodeJS.ProcessEnv): string | undefined {
  const raw = environment.ANTHROPIC_BASE_URL?.trim();
  if (!raw) return undefined;
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function inferIconFromHostname(hostname: string | undefined): ProviderInstanceIconId | undefined {
  if (!hostname) return undefined;
  if (hostname === "openrouter.ai" || hostname.endsWith(".openrouter.ai")) return "openrouter";
  if (hostname === "deepseek.com" || hostname.endsWith(".deepseek.com")) return "deepseek";
  if (
    hostname.includes("qwen") ||
    hostname === "dashscope.aliyuncs.com" ||
    hostname === "dashscope-intl.aliyuncs.com"
  ) {
    return "qwen";
  }
  if (hostname === "api.openai.com" || hostname.endsWith(".openai.com")) return "openai";
  if (hostname === "generativelanguage.googleapis.com") return "gemini";
  if (hostname === "api.x.ai" || hostname.endsWith(".x.ai")) return "grok";
  return undefined;
}

function inferBrandIconFromText(text: string): ProviderInstanceIconId | undefined {
  if (/\bopenrouter\b/i.test(text)) return "openrouter";
  if (/(?:^|[^a-z])qwen(?:$|[^a-z])/i.test(text)) return "qwen";
  if (/\bdeepseek\b/i.test(text)) return "deepseek";
  if (/\bgemini\b/i.test(text)) return "gemini";
  if (/\bgrok\b/i.test(text)) return "grok";
  if (/\b(?:openai|chatgpt)\b/i.test(text)) return "openai";
  return undefined;
}

function inferModelFamilyIcon(slugOrName: string): ProviderInstanceIconId | undefined {
  const normalized = slugOrName.trim();
  if (!normalized) return undefined;
  if (/(?:^|[/:_ -])qwen/i.test(normalized)) return "qwen";
  if (/(?:^|[/:_ -])deepseek/i.test(normalized)) return "deepseek";
  if (/(?:^|[/:_ -])gemini/i.test(normalized)) return "gemini";
  if (/(?:^|[/:_ -])grok/i.test(normalized)) return "grok";
  if (/(?:^|\/)(?:openai\/|gpt-|o[134](?:-|$))/i.test(normalized)) return "openai";
  return undefined;
}

function inferIconFromModels(
  models: ReadonlyArray<{ readonly slug: string; readonly name?: string | undefined }> | undefined,
): ProviderInstanceIconId | undefined {
  if (!models || models.length === 0) return undefined;
  let shared: ProviderInstanceIconId | undefined;
  for (const model of models) {
    const inferred =
      inferModelFamilyIcon(model.slug) ??
      (model.name ? inferModelFamilyIcon(model.name) : undefined);
    if (!inferred) return undefined;
    if (shared === undefined) {
      shared = inferred;
    } else if (shared !== inferred) {
      return undefined;
    }
  }
  return shared;
}

/**
 * Resolve the icon preset id for a configured provider instance.
 *
 * Explicit `icon` always wins. Otherwise, `claudeAgent` instances pointed at a
 * non-Anthropic `ANTHROPIC_BASE_URL` (OpenRouter, CheaperInference, local
 * Qwen/DeepSeek servers, etc.) infer a matching non-Anthropic icon so they do
 * not masquerade as Anthropic Claude accounts.
 */
export function resolveProviderInstanceIcon(input: {
  readonly driver: ProviderDriverKind | string;
  readonly instanceId: ProviderInstanceId | string;
  readonly displayName?: string | undefined;
  readonly icon?: string | undefined;
  readonly environment?: ProviderInstanceEnvironment | undefined;
  readonly models?:
    | ReadonlyArray<{ readonly slug: string; readonly name?: string | undefined }>
    | undefined;
}): string | undefined {
  const explicit = input.icon?.trim();
  if (explicit) return explicit;

  if (input.driver !== "claudeAgent") {
    return undefined;
  }

  const envRecord = environmentToRecord(input.environment);
  if (!claudeUsesCustomEndpoint(envRecord)) {
    return undefined;
  }

  const hostname = parseEndpointHostname(envRecord);
  const fromHost = inferIconFromHostname(hostname);
  if (fromHost) return fromHost;

  const identityText = `${input.displayName ?? ""} ${String(input.instanceId)}`;
  const fromIdentity = inferBrandIconFromText(identityText);
  if (fromIdentity) return fromIdentity;

  const fromModels = inferIconFromModels(input.models);
  if (fromModels) return fromModels;

  if (
    claudeEndpointHostIsLocal(envRecord) ||
    (hostname !== undefined && LOCAL_HOST_SUFFIX.test(hostname)) ||
    LOCAL_NAME_PATTERN.test(identityText)
  ) {
    return "local";
  }

  return "api";
}

export function stampResolvedProviderIcon(
  snapshot: ServerProvider,
  input: {
    readonly driver: ProviderDriverKind | string;
    readonly instanceId: ProviderInstanceId | string;
    readonly displayName?: string | undefined;
    readonly icon?: string | undefined;
    readonly environment?: ProviderInstanceEnvironment | undefined;
  },
): ServerProvider {
  const resolvedIcon = resolveProviderInstanceIcon({
    driver: input.driver,
    instanceId: input.instanceId,
    displayName: input.displayName ?? snapshot.displayName,
    icon: input.icon,
    environment: input.environment,
    models: snapshot.models,
  });
  if (!resolvedIcon || snapshot.icon === resolvedIcon) {
    return snapshot;
  }
  return {
    ...snapshot,
    icon: resolvedIcon,
  };
}
