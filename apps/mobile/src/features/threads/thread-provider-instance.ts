import { useMemo } from "react";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  normalizeProviderAccentColor,
  normalizeProviderInstanceIcon,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type {
  EnvironmentId,
  ModelCapabilities,
  ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  RoutingPrediction,
} from "@t3tools/contracts";
import { resolveModelSelectionEffortLabel } from "@t3tools/shared/model";
import {
  formatAutoRoutingLabel,
  formatRoutingPredictionTarget,
} from "@t3tools/shared/routingPresentation";

import type { ThreadListProvider } from "../../state/thread-list-environments";

/** What a thread row needs to draw the provider glyph and its account badge. */
export interface ThreadRowProviderInstance {
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly icon?: string | undefined;
  readonly showBadge: boolean;
}

export type ThreadModelSummaryProvider = ThreadListProvider & {
  readonly models?:
    | ReadonlyArray<{
        readonly slug: string;
        readonly name: string;
        readonly capabilities?: ModelCapabilities | null | undefined;
      }>
    | undefined;
};

export function resolveProviderInstanceById(
  providers: ReadonlyArray<ThreadListProvider> | undefined,
  instanceId: ProviderInstanceId | undefined,
): ThreadRowProviderInstance | null {
  if (providers === undefined || instanceId === undefined) return null;
  const snapshot = providers.find((provider) => provider.instanceId === instanceId);
  if (!snapshot) return null;
  const entry = {
    driverKind: snapshot.driver,
    displayName: resolveProviderInstanceDisplayName(snapshot),
    accentColor: normalizeProviderAccentColor(snapshot.accentColor),
    icon: normalizeProviderInstanceIcon(snapshot.icon),
  };
  return {
    ...entry,
    showBadge: shouldShowInstanceBadge(
      entry,
      providers.map((provider) => ({ driverKind: provider.driver, icon: provider.icon })),
    ),
  };
}

/**
 * Resolve the provider instance a thread runs on, scoped to the thread's own
 * environment: default instance ids are the driver slug, so the same id
 * names a different account on every server.
 */
export function resolveThreadProviderInstance(
  providers: ReadonlyArray<ThreadListProvider> | undefined,
  thread: EnvironmentThreadShell,
): ThreadRowProviderInstance | null {
  const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  return resolveProviderInstanceById(providers, instanceId);
}

function shouldIncludeAccountDisplayName(input: {
  readonly instance: ThreadRowProviderInstance | null;
  readonly providerSnapshot: ThreadListProvider | undefined;
  readonly modelLabel: string | null;
}): boolean {
  if (!input.instance) {
    return false;
  }
  const isDistinctAccount =
    input.instance.showBadge ||
    (input.providerSnapshot !== undefined &&
      String(input.providerSnapshot.instanceId) !== String(input.providerSnapshot.driver));
  if (!isDistinctAccount) {
    return false;
  }
  return (
    !input.modelLabel || input.instance.displayName.toLowerCase() !== input.modelLabel.toLowerCase()
  );
}

function formatPredictedAutoTarget(input: {
  readonly prediction: RoutingPrediction;
  readonly providers?: ReadonlyArray<ThreadModelSummaryProvider> | null | undefined;
}): string {
  const providers = input.providers ?? undefined;
  const providerSnapshot = providers?.find(
    (candidate) => candidate.instanceId === input.prediction.instanceId,
  );
  const instance = resolveProviderInstanceById(providers, input.prediction.instanceId);
  const includeAccount =
    Boolean(input.prediction.accountName?.trim()) ||
    shouldIncludeAccountDisplayName({
      instance,
      providerSnapshot,
      modelLabel: input.prediction.modelName,
    });
  return formatRoutingPredictionTarget({
    prediction: input.prediction,
    accounts: providers,
    includeAccount,
    compactEffort: true,
  });
}

export function formatAutoTargetSubtitle(input: {
  readonly prediction?: RoutingPrediction | null | undefined;
  readonly selection?: ModelSelection | null | undefined;
  readonly providers?: ReadonlyArray<ThreadModelSummaryProvider> | null | undefined;
}): string {
  if (input.prediction) {
    const target = formatPredictedAutoTarget({
      prediction: input.prediction,
      providers: input.providers,
    });
    if (target) return target;
  }
  if (input.selection) {
    const target = formatComposerModelControlLabel({
      selection: input.selection,
      providers: input.providers,
      fallbackLabel: "",
    });
    if (target) return target;
  }
  return "Picks the best account, model, and effort";
}

export function formatComposerModelControlLabel(input: {
  readonly selection: ModelSelection | null | undefined;
  readonly modelLabel?: string | null | undefined;
  readonly capabilities?: ModelCapabilities | null | undefined;
  readonly providers?: ReadonlyArray<ThreadModelSummaryProvider> | null | undefined;
  readonly fallbackLabel?: string;
  readonly isAuto?: boolean | undefined;
  readonly routingPrediction?: RoutingPrediction | null | undefined;
}): string {
  const fallback = input.fallbackLabel ?? "Choose model";
  if (input.isAuto && input.routingPrediction) {
    const target = formatPredictedAutoTarget({
      prediction: input.routingPrediction,
      providers: input.providers,
    });
    return formatAutoRoutingLabel(target);
  }
  const explicitLabel = input.modelLabel?.trim() || null;
  if (!input.selection) {
    if (input.isAuto) {
      return formatAutoRoutingLabel(explicitLabel);
    }
    return explicitLabel ?? fallback;
  }
  const providerSnapshot = input.providers?.find(
    (candidate) => candidate.instanceId === input.selection?.instanceId,
  );
  const modelEntry = providerSnapshot?.models?.find(
    (candidate) => candidate.slug === input.selection?.model,
  );
  const resolvedModelLabel =
    explicitLabel ?? modelEntry?.name.trim() ?? (input.selection.model.trim() || null);
  if (!resolvedModelLabel) {
    return input.isAuto ? formatAutoRoutingLabel(null) : fallback;
  }
  const instance = resolveProviderInstanceById(
    input.providers ?? undefined,
    input.selection.instanceId,
  );
  const accountLabel = shouldIncludeAccountDisplayName({
    instance,
    providerSnapshot,
    modelLabel: resolvedModelLabel,
  })
    ? (instance?.displayName ?? null)
    : null;
  const effortLabel = resolveModelSelectionEffortLabel({
    selection: input.selection,
    capabilities: input.capabilities ?? modelEntry?.capabilities,
    compact: true,
  });
  const target = [accountLabel, resolvedModelLabel, effortLabel]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  return input.isAuto ? formatAutoRoutingLabel(target) : target;
}

/** Compact per-turn attribution (account, model, effort) for an assistant message footer. */
export function formatRunModelAttribution(input: {
  readonly providerInstanceId?: ProviderInstanceId | null | undefined;
  readonly modelSelection: ModelSelection | null | undefined;
  readonly providers?: ReadonlyArray<ThreadModelSummaryProvider> | null | undefined;
}): string | null {
  if (!input.modelSelection) {
    return null;
  }
  const selection =
    input.providerInstanceId && input.providerInstanceId !== input.modelSelection.instanceId
      ? { ...input.modelSelection, instanceId: input.providerInstanceId }
      : input.modelSelection;
  const label = formatComposerModelControlLabel({
    selection,
    providers: input.providers,
    fallbackLabel: "",
  }).trim();
  return label.length > 0 ? label : null;
}

export function formatThreadModelSummary(input: {
  readonly thread: EnvironmentThreadShell | null | undefined;
  readonly providers?: ReadonlyArray<ThreadModelSummaryProvider> | null | undefined;
  readonly preferSelectionInstance?: boolean;
  readonly isAuto?: boolean | undefined;
  readonly routingPrediction?: RoutingPrediction | null | undefined;
}): string | null {
  if (!input.thread) {
    return null;
  }
  if (input.isAuto && input.routingPrediction) {
    const target = formatPredictedAutoTarget({
      prediction: input.routingPrediction,
      providers: input.providers,
    });
    return formatAutoRoutingLabel(target);
  }
  const selection = input.thread.modelSelection;
  const activeInstanceId = input.preferSelectionInstance
    ? selection.instanceId
    : (input.thread.runtime?.providerInstanceId ?? selection.instanceId);
  const providers = input.providers ?? undefined;
  const providerSnapshot = providers?.find(
    (candidate) => candidate.instanceId === activeInstanceId,
  );
  const instance = resolveProviderInstanceById(providers, activeInstanceId);
  const modelEntry = providerSnapshot?.models?.find(
    (candidate) => candidate.slug === selection.model,
  );
  const modelLabel = modelEntry?.name.trim() || selection.model.trim() || null;
  const effortLabel = modelLabel
    ? resolveModelSelectionEffortLabel({
        selection,
        capabilities: modelEntry?.capabilities,
        compact: true,
      })
    : null;
  const accountLabel = shouldIncludeAccountDisplayName({
    instance,
    providerSnapshot,
    modelLabel,
  })
    ? (instance?.displayName ?? null)
    : null;
  const summary = [accountLabel, modelLabel, effortLabel]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  if (summary.length === 0) {
    return input.isAuto ? formatAutoRoutingLabel(null) : null;
  }
  return input.isAuto ? formatAutoRoutingLabel(summary) : summary;
}

export function formatThreadHeaderSubtitle(input: {
  readonly projectTitle?: string | null | undefined;
  readonly modelSummary?: string | null | undefined;
  readonly environmentLabel?: string | null | undefined;
}): string {
  return [
    input.projectTitle?.trim() || null,
    input.modelSummary?.trim() || null,
    input.environmentLabel?.trim() || null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

/**
 * Builds a resolver handing out reference-stable `ThreadRowProviderInstance`
 * objects. `resolveThreadProviderInstance` builds a fresh object per call,
 * which breaks the memoized row's props comparison on every parent render —
 * the result only depends on (environment, instance id), so one cache per
 * provider-list generation keeps each row's `providerInstance` prop stable
 * until the instance behind the row actually changes.
 */
export function createThreadRowProviderInstanceResolver(
  providersByEnvironmentId: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadListProvider>>,
): (thread: EnvironmentThreadShell) => ThreadRowProviderInstance | null {
  const cache = new Map<string, ThreadRowProviderInstance | null>();
  return (thread) => {
    const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
    const cacheKey = `${thread.environmentId}|${instanceId ?? ""}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return cached;
    const resolved = resolveThreadProviderInstance(
      providersByEnvironmentId.get(thread.environmentId),
      thread,
    );
    cache.set(cacheKey, resolved);
    return resolved;
  };
}

/** List-scoped wrapper: one cache per provider-list generation. */
export function useThreadRowProviderInstanceResolver(
  providersByEnvironmentId: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadListProvider>>,
): (thread: EnvironmentThreadShell) => ThreadRowProviderInstance | null {
  return useMemo(
    () => createThreadRowProviderInstanceResolver(providersByEnvironmentId),
    [providersByEnvironmentId],
  );
}
