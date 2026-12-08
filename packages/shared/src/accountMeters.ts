/**
 * Weekly allowance meters for the subscription accounts agents run on, shared by the Agents
 * tab and the server's account rebalance so both read the same number the same way.
 *
 * @module accountMeters
 */
import type {
  ProviderDriverKind,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";

/** Weekly use at which an account turns amber and the rebalance starts moving agents off it. */
export const REBALANCE_PERCENT = 80;
/** Weekly use at which an account turns red. */
const CRITICAL_PERCENT = 95;

export type AccountFamily = "claude" | "chatgpt" | "antigravity";
export type AccountMeterTone = "unknown" | "normal" | "warn" | "critical";

export interface AccountMeter {
  readonly instanceId: string;
  readonly name: string;
  readonly family: AccountFamily;
  /** Weekly use of the whole account, or null when the provider has not reported it. */
  readonly usedPercent: number | null;
  readonly resetsAt: string | null;
  /** Any account-wide window is used up, so nothing can run until it resets. */
  readonly lockedOut: boolean;
  readonly tone: AccountMeterTone;
  /**
   * Where the plan's use is shown instead, when the provider cannot report it (a ChatGPT plan
   * shared with Codex is tracked only in ChatGPT's own settings). Null when the meter has a number.
   */
  readonly trackedElsewhere: { readonly label: string; readonly url: string } | null;
}

/** Subscription names used by the board and composer. Preserve explicitly renamed accounts. */
export function accountLabel(instanceId: string, fallback?: string | null): string {
  const name = fallback?.trim() || instanceId;
  if (instanceId === "codex" && name.toLowerCase() === "codex") return "ChatGPT";
  if (
    (instanceId === "claudeAgent" || instanceId === "claude-2") &&
    (name === instanceId || name === "Claude" || name === "Claude Agent")
  ) {
    return instanceId === "claudeAgent" ? "Claude 1" : "Claude 2";
  }
  return name;
}

function familyOf(driver: ProviderDriverKind | string): AccountFamily | null {
  if (driver === "claudeAgent") return "claude";
  if (driver === "codex") return "chatgpt";
  if (driver === "antigravity") return "antigravity";
  return null;
}

/** Weekly window ids that belong to one model's own allowance, e.g. Claude's `seven_day_fable`. */
function isModelScoped(
  provider: Pick<ServerProvider, "driver" | "models">,
  window: Pick<ServerProviderUsageWindow, "id">,
): boolean {
  if (provider.driver !== "claudeAgent" || !window.id.startsWith("seven_day_")) return false;
  const scope = window.id.slice("seven_day_".length);
  return (provider.models ?? []).some((model) =>
    model.slug
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .includes(scope),
  );
}

export function meterTone(usedPercent: number | null, lockedOut: boolean): AccountMeterTone {
  if (lockedOut) return "critical";
  if (usedPercent === null) return "unknown";
  if (usedPercent >= CRITICAL_PERCENT) return "critical";
  if (usedPercent >= REBALANCE_PERCENT) return "warn";
  return "normal";
}

const PAY_PER_USE_AUTH = new Set([
  "apiKey",
  "bedrock",
  "gemini-api-key",
  "agent-platform",
  "oauth-business",
]);

/**
 * A subscription account worth metering: a Claude, ChatGPT, or Antigravity instance that is
 * switched on and signs in to a plan. API keys, Bedrock, enterprise endpoints, and custom
 * endpoints have no weekly limit: they report `unsupported`, or say so in their sign-in type
 * before the first probe lands.
 */
export function isMeteredAccount(
  provider: Pick<ServerProvider, "driver" | "enabled" | "usageLimits" | "auth">,
): boolean {
  return (
    familyOf(provider.driver) !== null &&
    provider.enabled !== false &&
    provider.usageLimits?.unavailable?.reason !== "unsupported" &&
    !PAY_PER_USE_AUTH.has(provider.auth?.type ?? "")
  );
}

/**
 * A plan account whose provider cannot report its use but says where to see it, such as a
 * ChatGPT plan shared with Codex. Shown beside the meters so the account is not missing from the
 * list; it never counts as having room, since its use is unknown.
 */
export function isTrackedElsewhere(
  provider: Pick<ServerProvider, "driver" | "enabled" | "usageLimits" | "auth">,
): boolean {
  return (
    familyOf(provider.driver) !== null &&
    provider.enabled !== false &&
    provider.auth?.status !== "unauthenticated" &&
    provider.usageLimits?.unavailable?.reason === "unsupported" &&
    provider.usageLimits.externalUsage !== undefined &&
    !PAY_PER_USE_AUTH.has(provider.auth?.type ?? "")
  );
}

/**
 * The name a meter shows. A ChatGPT plan is the account Codex runs on, so it says so, the way the
 * Claude accounts read "Claude 1" and "Claude 2".
 */
export function meterLabel(meter: Pick<AccountMeter, "name" | "family">): string {
  return meter.family === "chatgpt" && !/codex/i.test(meter.name)
    ? `${meter.name} (Codex)`
    : meter.name;
}

type AntigravityQuotaBucket = "gemini" | "3p";

function antigravityModelBucket(model: string): AntigravityQuotaBucket {
  return model.trim().toLowerCase().includes("gemini") ? "gemini" : "3p";
}

function antigravityWindowBucket(windowId: string): AntigravityQuotaBucket | null {
  const normalized = windowId.trim().toLowerCase();
  if (normalized.startsWith("gemini-") || normalized.startsWith("gemini_")) return "gemini";
  if (normalized.startsWith("3p-") || normalized.startsWith("3p_")) return "3p";
  return null;
}

function isAntigravityLockedOut(
  windows: ReadonlyArray<Pick<ServerProviderUsageWindow, "id" | "usedPercent">>,
  targetBucket: AntigravityQuotaBucket | null,
): boolean {
  if (targetBucket !== null) {
    return windows.some((window) => window.usedPercent >= 100);
  }
  const bucketed = new Map<
    AntigravityQuotaBucket,
    Array<Pick<ServerProviderUsageWindow, "usedPercent">>
  >();
  for (const window of windows) {
    const bucket = antigravityWindowBucket(window.id);
    if (bucket === null) {
      if (window.usedPercent >= 100) return true;
      continue;
    }
    const list = bucketed.get(bucket);
    if (list) list.push(window);
    else bucketed.set(bucket, [window]);
  }
  if (bucketed.size === 0) return false;
  return [...bucketed.values()].every((list) => list.some((window) => window.usedPercent >= 100));
}

export function accountMeter(
  provider: Pick<
    ServerProvider,
    "instanceId" | "driver" | "displayName" | "models" | "usageLimits"
  >,
  now: number,
  model?: string | null,
): AccountMeter | null {
  const family = familyOf(provider.driver);
  if (!family) return null;
  const targetBucket =
    provider.driver === "antigravity" && model != null && model.trim().length > 0
      ? antigravityModelBucket(model)
      : null;
  const accountWide = (provider.usageLimits?.windows ?? []).filter((window) => {
    if (isModelScoped(provider, window)) return false;
    // A window that already reset is stale until the next probe lands.
    if (window.resetsAt && Date.parse(window.resetsAt) <= now) return false;
    if (targetBucket !== null) {
      const windowBucket = antigravityWindowBucket(window.id);
      if (windowBucket !== null && windowBucket !== targetBucket) return false;
    }
    return true;
  });
  const weekly = accountWide
    .filter((window) => window.kind === "weekly")
    .reduce<ServerProviderUsageWindow | null>(
      (worst, window) => (worst && worst.usedPercent >= window.usedPercent ? worst : window),
      null,
    );
  const lockedOut =
    provider.driver === "antigravity"
      ? isAntigravityLockedOut(accountWide, targetBucket)
      : accountWide.some((window) => window.usedPercent >= 100);
  const usedPercent = weekly ? Math.round(weekly.usedPercent) : null;
  return {
    instanceId: provider.instanceId,
    name: accountLabel(provider.instanceId, provider.displayName),
    family,
    usedPercent,
    resetsAt: weekly?.resetsAt ?? null,
    lockedOut,
    tone: meterTone(usedPercent, lockedOut),
    trackedElsewhere:
      provider.usageLimits?.unavailable?.reason === "unsupported" &&
      provider.usageLimits.externalUsage
        ? {
            label: provider.usageLimits.externalUsage.label,
            url: provider.usageLimits.externalUsage.url,
          }
        : null,
  };
}

/** Room to take more work: reported, under the rebalance line, and not locked out. */
export function hasRoom(meter: AccountMeter): boolean {
  return !meter.lockedOut && meter.usedPercent !== null && meter.usedPercent < REBALANCE_PERCENT;
}

/** Past the rebalance line (or locked out) before its weekly reset. */
export function isOverRebalanceLine(meter: AccountMeter): boolean {
  return meter.lockedOut || (meter.usedPercent !== null && meter.usedPercent >= REBALANCE_PERCENT);
}
