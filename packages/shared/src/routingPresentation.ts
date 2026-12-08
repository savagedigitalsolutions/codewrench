import type {
  AutoPilotAccountView,
  ModelCapabilities,
  ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  RoutingDecision,
  RoutingPrediction,
  ServerProvider,
  ServerSettings,
} from "@t3tools/contracts";

import { accountLabel } from "./accountMeters.ts";
import { formatEffortLabel } from "./model.ts";

export interface RoutingAccountSummary {
  readonly instanceId: ProviderInstanceId;
  readonly displayName?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly driver?: string | null | undefined;
  readonly models?:
    | ReadonlyArray<{
        readonly slug: string;
        readonly name: string;
        readonly capabilities?: ModelCapabilities | null | undefined;
      }>
    | undefined;
}

export type RoutingMoveNoticeKind = "failover" | "move" | "effort_step_down" | "split";

export interface RoutingMoveNotice {
  readonly kind: RoutingMoveNoticeKind;
  readonly badge: string;
  readonly transition: string;
  readonly reason: string | null;
  readonly isQuotaFailover: boolean;
  readonly accountChanged: boolean;
  readonly modelChanged: boolean;
  readonly effortChanged: boolean;
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly decision: RoutingDecision;
}

export type UsageLimitFallbackAccountState = "available" | "caution" | "exhausted";

export interface UsageLimitFallbackOption {
  readonly instanceId: ProviderInstanceId;
  readonly accountLabel: string;
  readonly modelSlug: string;
  readonly modelName: string;
  readonly driver: ProviderDriverKind;
  readonly selection: ModelSelection;
  readonly label: string;
  readonly accountState?: UsageLimitFallbackAccountState | undefined;
  readonly meterSummary?: string | null | undefined;
}

export interface UsageLimitFallbackPlan {
  readonly options: ReadonlyArray<UsageLimitFallbackOption>;
  readonly canSwitchToAuto: boolean;
  readonly primaryOption: UsageLimitFallbackOption | null;
}

const EFFORT_RANK: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  minimal: 1,
  min: 1,
  low: 2,
  medium: 3,
  med: 3,
  high: 4,
  xhigh: 5,
  "extra high": 5,
  max: 6,
  maximum: 6,
  ultrathink: 7,
  ultracode: 7,
};

const QUOTA_REASON_PATTERN = /\b(usage limit|rate limit|quota|allowance|exhausted|cooldown)\b/i;

function trimOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function normalizeEffortKey(raw: string | null | undefined): string | null {
  const trimmed = trimOrNull(raw);
  if (!trimmed) return null;
  return trimmed.toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

/**
 * Whether the active selection represents Automatic Routing (`Auto`) rather
 * than a user-pinned model choice. Mirrors Desktop's `isAutoSelection`.
 */
export function isAutoRoutingSelection(input: {
  readonly routingMode: ServerSettings["routingMode"] | null | undefined;
  readonly selection: Pick<ModelSelection, "instanceId" | "model"> | null | undefined;
  readonly targetSelection?: Pick<ModelSelection, "instanceId" | "model"> | null | undefined;
  readonly explicit?: boolean | null | undefined;
}): boolean {
  if (input.routingMode !== "automatic") return false;
  if (input.explicit === true) return false;
  if (!input.selection) return false;
  if (input.targetSelection === undefined) return true;
  if (input.targetSelection === null) return false;
  return (
    input.selection.instanceId === input.targetSelection.instanceId &&
    input.selection.model === input.targetSelection.model
  );
}

/** Format an Auto-Pilot trigger or header label with its resolved target. */
export function formatAutoRoutingLabel(targetLabel: string | null | undefined): string {
  const trimmed = trimOrNull(targetLabel);
  if (!trimmed) return "Auto";
  if (trimmed === "Auto" || trimmed.startsWith("Auto · ")) return trimmed;
  return `Auto · ${trimmed}`;
}

/** True when Auto-Pilot stepped effort down relative to the prior effort. */
export function isRoutingEffortStepDown(
  fromEffort: string | null | undefined,
  toEffort: string | null | undefined,
): boolean {
  const fromKey = normalizeEffortKey(fromEffort);
  const toKey = normalizeEffortKey(toEffort);
  if (!fromKey || !toKey) return false;
  const fromRank = EFFORT_RANK[fromKey];
  const toRank = EFFORT_RANK[toKey];
  return fromRank !== undefined && toRank !== undefined && toRank < fromRank;
}

/** Resolve a display name for a routed provider account. */
function resolveRoutingAccountName(
  instanceId: ProviderInstanceId,
  accounts?: ReadonlyArray<RoutingAccountSummary> | null,
  explicitName?: string | null,
): string {
  const explicit = trimOrNull(explicitName);
  if (explicit) return explicit;
  const entry = accounts?.find((account) => account.instanceId === instanceId);
  const catalogName = trimOrNull(entry?.displayName) ?? trimOrNull(entry?.name);
  if (catalogName) return catalogName;
  return accountLabel(instanceId);
}

/** Resolve a human-readable model display name from an account catalog. */
function resolveRoutingModelName(
  instanceId: ProviderInstanceId,
  modelSlug: string,
  accounts?: ReadonlyArray<RoutingAccountSummary> | null,
  explicitName?: string | null,
): string {
  const explicit = trimOrNull(explicitName);
  if (explicit) return explicit;
  const entry = accounts?.find((account) => account.instanceId === instanceId);
  const model = entry?.models?.find((candidate) => candidate.slug === modelSlug);
  return trimOrNull(model?.name) ?? (trimOrNull(modelSlug) || modelSlug);
}

/**
 * Format a single routing endpoint (e.g. `Claude 1 / Opus 4.7 · High` for
 * transition notices, or `Claude 1 · Opus 4.7 · High` for compact pills).
 */
function formatRoutingEndpoint(input: {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly modelName?: string | null | undefined;
  readonly effort?: string | null | undefined;
  readonly accountName?: string | null | undefined;
  readonly accounts?: ReadonlyArray<RoutingAccountSummary> | null | undefined;
  readonly includeAccount?: boolean | undefined;
  readonly compactEffort?: boolean | undefined;
  readonly accountSeparator?: "slash" | "dot" | undefined;
}): string {
  const modelText = resolveRoutingModelName(
    input.instanceId,
    input.model,
    input.accounts,
    input.modelName,
  );
  const effortText = formatEffortLabel(input.effort, {
    compact: input.compactEffort === true,
  });
  const accountText = input.includeAccount
    ? resolveRoutingAccountName(input.instanceId, input.accounts, input.accountName)
    : null;
  const includeDistinctAccount =
    accountText !== null && accountText.toLowerCase() !== modelText.toLowerCase();

  if (input.accountSeparator === "dot") {
    return [includeDistinctAccount ? accountText : null, modelText, effortText]
      .filter((part): part is string => Boolean(part))
      .join(" · ");
  }

  const head = includeDistinctAccount ? `${accountText} / ${modelText}` : modelText;
  return effortText ? `${head} · ${effortText}` : head;
}

/** Format a resolved `RoutingPrediction` target into `Account · Model · Effort`. */
export function formatRoutingPredictionTarget(input: {
  readonly prediction: RoutingPrediction;
  readonly accounts?: ReadonlyArray<RoutingAccountSummary> | null | undefined;
  readonly includeAccount?: boolean | undefined;
  readonly compactEffort?: boolean | undefined;
}): string {
  const includeAccount =
    input.includeAccount ??
    (Boolean(trimOrNull(input.prediction.accountName)) || (input.accounts?.length ?? 0) > 1);
  return formatRoutingEndpoint({
    instanceId: input.prediction.instanceId,
    model: input.prediction.model,
    modelName: input.prediction.modelName,
    effort: input.prediction.effort,
    accountName: input.prediction.accountName,
    accounts: input.accounts,
    includeAccount,
    compactEffort: input.compactEffort,
    accountSeparator: "dot",
  });
}

/**
 * Describe a meaningful automatic routing move or quota failover for inline
 * timeline display. Returns `null` for unapplied shadow decisions or ordinary
 * turns where account, model, and effort did not change.
 */
export function describeRoutingMove(
  decision: RoutingDecision,
  accounts?: ReadonlyArray<RoutingAccountSummary> | null,
  options?: { readonly compactEffort?: boolean },
): RoutingMoveNotice | null {
  if (!decision.applied) return null;

  const reason = trimOrNull(decision.reason);
  const splitCount = decision.split?.children.length ?? 0;
  if (splitCount >= 2) {
    const label = `Split into ${splitCount} threads`;
    return {
      kind: "split",
      badge: "Auto-split",
      transition: label,
      reason,
      isQuotaFailover: false,
      accountChanged: false,
      modelChanged: false,
      effortChanged: false,
      fromLabel: label,
      toLabel: label,
      decision,
    };
  }

  const accountChanged = decision.fromInstanceId !== decision.toInstanceId;
  const modelChanged = decision.fromModel !== decision.toModel;
  const fromEffortKey = normalizeEffortKey(decision.fromEffort);
  const toEffortKey = normalizeEffortKey(decision.toEffort);
  const effortChanged =
    fromEffortKey !== null && toEffortKey !== null && fromEffortKey !== toEffortKey;
  const stepDown = isRoutingEffortStepDown(decision.fromEffort, decision.toEffort);
  const isQuotaFailover =
    decision.diagnostics?.reasonCode === "usage_limit_failover" ||
    ((accountChanged || modelChanged) && reason !== null && QUOTA_REASON_PATTERN.test(reason));

  if (!isQuotaFailover && !accountChanged && !modelChanged && !effortChanged) {
    return null;
  }

  const distinctAccounts = new Set(accounts?.map((account) => account.instanceId) ?? []);
  const includeAccount = accountChanged || isQuotaFailover || distinctAccounts.size > 1;
  const compactEffort = options?.compactEffort === true;

  const fromLabel = formatRoutingEndpoint({
    instanceId: decision.fromInstanceId,
    model: decision.fromModel,
    effort: decision.fromEffort,
    accounts,
    includeAccount,
    compactEffort,
    accountSeparator: "slash",
  });
  const toLabel = formatRoutingEndpoint({
    instanceId: decision.toInstanceId,
    model: decision.toModel,
    modelName: decision.toModelName,
    effort: decision.toEffort ?? (decision.effort !== "unknown" ? decision.effort : null),
    accounts,
    includeAccount,
    compactEffort,
    accountSeparator: "slash",
  });

  const kind: RoutingMoveNoticeKind = isQuotaFailover
    ? "failover"
    : !accountChanged && !modelChanged && stepDown
      ? "effort_step_down"
      : "move";

  const badge =
    kind === "failover"
      ? "Quota failover"
      : kind === "effort_step_down"
        ? "Lower effort"
        : "Auto-routed";

  return {
    kind,
    badge,
    transition: `${fromLabel} → ${toLabel}`,
    reason:
      reason ??
      (isQuotaFailover ? "Automatically switched after hitting the account usage limit." : null),
    isQuotaFailover,
    accountChanged,
    modelChanged,
    effortChanged,
    fromLabel,
    toLabel,
    decision,
  };
}

function isReadyFallbackProvider(provider: ServerProvider): boolean {
  if (!provider.enabled || !provider.installed) return false;
  if (provider.auth.status === "unauthenticated") return false;
  if (provider.driver === "antigravity" && provider.availability === "unavailable") return false;
  return provider.models.length > 0;
}

function pickProviderFallbackModel(provider: ServerProvider) {
  return (
    provider.models.find((model) => model.isDefault === true && model.isLegacy !== true) ??
    provider.models.find((model) => model.isLegacy !== true) ??
    provider.models[0] ??
    null
  );
}

const ACCOUNT_STATE_PRIORITY: Readonly<Record<UsageLimitFallbackAccountState, number>> = {
  available: 0,
  caution: 1,
  exhausted: 2,
};

function summarizeProviderUsage(provider: ServerProvider): {
  readonly state: UsageLimitFallbackAccountState;
  readonly peakPercentUsed: number | null;
} {
  const windows = provider.usageLimits?.windows;
  if (!windows || windows.length === 0) {
    return { state: "available", peakPercentUsed: null };
  }
  let peak = 0;
  for (const window of windows) {
    if (window.usedPercent > peak) {
      peak = window.usedPercent;
    }
  }
  if (peak >= 99) {
    return { state: "exhausted", peakPercentUsed: peak };
  }
  if (peak >= 80) {
    return { state: "caution", peakPercentUsed: peak };
  }
  return { state: "available", peakPercentUsed: peak };
}

/**
 * Compute one-tap fallback account/model choices for a usage-limited thread.
 * Excludes the currently limited account and any account known to be exhausted,
 * sorting healthy accounts with lower usage first.
 */
export function selectUsageLimitFallbackOptions(input: {
  readonly providers: ReadonlyArray<ServerProvider> | null | undefined;
  readonly currentInstanceId: ProviderInstanceId | null | undefined;
  readonly canSwitchProvider: boolean;
  readonly routingMode?: ServerSettings["routingMode"] | null | undefined;
  readonly supportsRoutingPreview?: boolean | undefined;
  readonly autoPilotAccounts?: ReadonlyArray<AutoPilotAccountView> | null | undefined;
}): UsageLimitFallbackPlan {
  if (!input.canSwitchProvider || !input.providers || input.providers.length === 0) {
    return { options: [], canSwitchToAuto: false, primaryOption: null };
  }

  const statusByInstance = new Map<ProviderInstanceId, AutoPilotAccountView>(
    (input.autoPilotAccounts ?? []).map((account) => [account.instanceId, account]),
  );

  const candidates: Array<{
    readonly option: UsageLimitFallbackOption;
    readonly stateRank: number;
    readonly percentUsed: number;
  }> = [];

  for (const provider of input.providers) {
    if (provider.instanceId === input.currentInstanceId) continue;
    if (!isReadyFallbackProvider(provider)) continue;

    const autoPilotAccount = statusByInstance.get(provider.instanceId);
    const usage = summarizeProviderUsage(provider);
    if (usage.state === "exhausted") continue;

    const model = pickProviderFallbackModel(provider);
    if (!model) continue;

    const accountName =
      trimOrNull(provider.displayName) ??
      trimOrNull(autoPilotAccount?.name) ??
      accountLabel(provider.instanceId);
    const modelName = trimOrNull(model.name) ?? model.slug;
    const meterSummary =
      usage.peakPercentUsed !== null ? `${Math.round(usage.peakPercentUsed)}% used` : null;

    candidates.push({
      option: {
        instanceId: provider.instanceId,
        accountLabel: accountName,
        modelSlug: model.slug,
        modelName,
        driver: provider.driver,
        selection: {
          instanceId: provider.instanceId,
          model: model.slug,
        },
        label:
          accountName.toLowerCase() === modelName.toLowerCase()
            ? modelName
            : `${accountName} · ${modelName}`,
        accountState: usage.state,
        meterSummary,
      },
      stateRank: ACCOUNT_STATE_PRIORITY[usage.state] + (autoPilotAccount?.use === false ? 0.5 : 0),
      percentUsed: usage.peakPercentUsed ?? 50,
    });
  }

  candidates.sort((left, right) => {
    if (left.stateRank !== right.stateRank) return left.stateRank - right.stateRank;
    if (left.percentUsed !== right.percentUsed) return left.percentUsed - right.percentUsed;
    return left.option.accountLabel.localeCompare(right.option.accountLabel);
  });

  const options = candidates.map((entry) => entry.option);
  const canSwitchToAuto =
    input.supportsRoutingPreview === true && input.routingMode === "manual" && options.length > 0;

  return {
    options,
    canSwitchToAuto,
    primaryOption: options[0] ?? null,
  };
}
