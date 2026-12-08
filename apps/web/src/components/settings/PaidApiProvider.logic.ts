import { ProviderDriverKind, type ProviderInstanceConfig } from "@t3tools/contracts";

import { deriveAvailableInstanceId, slugifyLabel } from "./AddProviderInstanceDialog.logic";

export type PaidApiServiceId = "openrouter" | "cheaperinference" | "other";

export interface PaidApiService {
  readonly id: PaidApiServiceId;
  readonly label: string;
  readonly baseUrl: string;
  readonly models: readonly string[];
}

export const PAID_API_SERVICES: readonly PaidApiService[] = [
  {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api",
    models: ["deepseek/deepseek-v4.1-flash-1017"],
  },
  {
    id: "cheaperinference",
    label: "CheaperInference",
    baseUrl: "https://api.cheaperinference.com",
    models: ["deepseek-v4.1-flash"],
  },
  { id: "other", label: "Other Anthropic-Compatible Endpoint", baseUrl: "", models: [] },
];

const PAID_API_SERVICE_BY_ID: Readonly<Record<PaidApiServiceId, PaidApiService>> =
  Object.fromEntries(PAID_API_SERVICES.map((service) => [service.id, service])) as Record<
    PaidApiServiceId,
    PaidApiService
  >;

export const PAID_API_BILLING_NOTE =
  "Work sent to this service is billed by it and goes to that company. Auto-Pilot uses it only as you allow under Paid Models.";

export interface PaidApiDraft {
  readonly service: PaidApiServiceId;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly modelsText: string;
}

export interface PaidApiErrors {
  readonly displayName?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly models?: string;
}

export function initialPaidApiDraft(service: PaidApiServiceId): PaidApiDraft {
  const preset = PAID_API_SERVICE_BY_ID[service];
  return {
    service,
    displayName: service === "other" ? "" : preset.label,
    baseUrl: preset.baseUrl,
    apiKey: "",
    modelsText: preset.models.join("\n"),
  };
}

/** Switching service refills URL and models, and renames only if the name was never edited. */
export function switchPaidApiService(draft: PaidApiDraft, service: PaidApiServiceId): PaidApiDraft {
  const previous = PAID_API_SERVICE_BY_ID[draft.service];
  const next = initialPaidApiDraft(service);
  const nameUntouched = draft.displayName === (draft.service === "other" ? "" : previous.label);
  return {
    ...next,
    apiKey: draft.apiKey,
    displayName: nameUntouched ? next.displayName : draft.displayName,
  };
}

export function parseModelList(text: string): string[] {
  const seen = new Set<string>();
  for (const line of text.split(/[\r\n]+/)) {
    const id = line.trim();
    if (id) seen.add(id);
  }
  return [...seen];
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false;
  const [a, b] = parts.map(Number) as [number, number, number, number];
  if (parts.some((part) => Number(part) > 255)) return false;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** Returns a plain-English error, or null when the endpoint is acceptable. */
export function validateEndpointUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return "Enter the endpoint address.";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Enter a full address, such as https://example.com/api.";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return "The address must start with https://.";
  }
  if (url.protocol === "http:" && !isPrivateOrLocalHost(url.hostname)) {
    return "Use https:// unless the endpoint runs on this computer or your local network.";
  }
  if (url.username || url.password) return "Remove the user name and password from the address.";
  return null;
}

export function validatePaidApiDraft(draft: PaidApiDraft): PaidApiErrors {
  const errors: { -readonly [K in keyof PaidApiErrors]: PaidApiErrors[K] } = {};
  if (!draft.displayName.trim()) errors.displayName = "Enter a name.";
  const urlError = validateEndpointUrl(draft.baseUrl);
  if (urlError) errors.baseUrl = urlError;
  if (!draft.apiKey.trim()) errors.apiKey = "Enter the API key.";
  if (parseModelList(draft.modelsText).length === 0) errors.models = "Add at least one model.";
  return errors;
}

export function hasPaidApiErrors(errors: PaidApiErrors): boolean {
  return Object.keys(errors).length > 0;
}

export function derivePaidApiInstanceId(
  displayName: string,
  existing: ReadonlySet<string>,
): string {
  const driver = ProviderDriverKind.make("claudeAgent");
  return deriveAvailableInstanceId(
    (label) => `${driver}_${slugifyLabel(label) || "api"}`,
    displayName,
    existing,
  );
}

/**
 * The saved instance. `homePath` is left out on purpose: the server gives a new
 * Claude instance on a custom endpoint its own config directory.
 */
export function buildPaidApiInstance(draft: PaidApiDraft): ProviderInstanceConfig {
  return {
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    displayName: draft.displayName.trim(),
    environment: [
      { name: "ANTHROPIC_BASE_URL", value: draft.baseUrl.trim(), sensitive: false },
      { name: "ANTHROPIC_AUTH_TOKEN", value: draft.apiKey.trim(), sensitive: true },
    ],
    config: { customModels: parseModelList(draft.modelsText) },
  };
}
