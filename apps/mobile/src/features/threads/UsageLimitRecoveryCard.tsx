import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  AutoPilotAccountView,
  EnvironmentId,
  ModelSelection,
  ServerConfig,
} from "@t3tools/contracts";
import {
  failedRunProviderLabel,
  usageLimitFailureTitle,
} from "@t3tools/shared/orchestrationV2ThreadError";
import {
  selectUsageLimitFallbackOptions,
  type UsageLimitFallbackOption,
} from "@t3tools/shared/routingPresentation";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Haptics from "expo-haptics";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadProjection } from "../../state/use-thread-detail";
import {
  buildUsageLimitFallbackContinueInput,
  MAX_VISIBLE_USAGE_LIMIT_FALLBACK_OPTIONS,
} from "./usage-limit-fallback";

export function UsageLimitRecoveryCard({
  thread,
  environmentId,
  serverConfig,
  canSwitchProvider = false,
  autoPilotAccounts,
  onSwitchModelSelection,
  onSelectAutoMode,
  onFallbackContinued,
}: {
  thread: EnvironmentThreadShell;
  environmentId: EnvironmentId;
  serverConfig?: ServerConfig | null;
  canSwitchProvider?: boolean;
  autoPilotAccounts?: ReadonlyArray<AutoPilotAccountView>;
  onSwitchModelSelection?: (selection: ModelSelection) => void;
  onSelectAutoMode?: () => void;
  onFallbackContinued?: () => void;
}) {
  const projection = useSelectedThreadProjection();
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata);
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = pendingAction !== null;

  const currentInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const fallbackPlan = useMemo(
    () =>
      selectUsageLimitFallbackOptions({
        providers: serverConfig?.providers,
        currentInstanceId,
        canSwitchProvider,
        routingMode: serverConfig?.settings?.routingMode,
        supportsRoutingPreview: serverConfig?.environment.capabilities.routingPreview === true,
        autoPilotAccounts,
      }),
    [
      autoPilotAccounts,
      canSwitchProvider,
      currentInstanceId,
      serverConfig?.environment.capabilities.routingPreview,
      serverConfig?.providers,
      serverConfig?.settings?.routingMode,
    ],
  );

  const resetAt = thread.runtime?.usageLimitResetAt ?? null;
  const canSchedule =
    resetAt !== null &&
    Date.parse(resetAt) > Date.parse(thread.latestRun?.completedAt ?? thread.updatedAt);
  const runId = thread.latestRun?.runId;
  const recovery = thread.limitRecovery;
  const scheduled =
    recovery?.runId === runId && recovery?.resetAt === resetAt && recovery?.autoResume;
  if (
    thread.runtime?.status !== "failed" ||
    thread.runtime.lastErrorClass !== "usage_limit" ||
    !runId
  )
    return null;
  const activeRunId = runId;
  const snoozed =
    recovery?.snooze === true &&
    recovery.runId === activeRunId &&
    recovery.resetAt === resetAt &&
    resetAt !== null &&
    thread.snoozedUntil !== null &&
    Date.parse(thread.snoozedUntil) === Date.parse(resetAt);

  const projectionThread = projection?.projection.thread;
  const visibleFallbacks = fallbackPlan.options.slice(0, MAX_VISIBLE_USAGE_LIMIT_FALLBACK_OPTIONS);

  async function toggle(action: "resume" | "snooze") {
    if (!resetAt || !canSchedule) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      setError("The reset time has passed. Retry the thread manually.");
      return;
    }
    setPendingAction(action);
    setError(null);
    try {
      const result = await updateMetadata({
        environmentId,
        input: {
          threadId: thread.id,
          limitRecovery: {
            runId: activeRunId,
            resetAt,
            ...(action === "resume" ? { autoResume: !scheduled } : { snooze: !snoozed }),
          },
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not change limit recovery.");
    } finally {
      setPendingAction(null);
    }
  }

  async function continueWithFallback(
    option: UsageLimitFallbackOption,
    options?: { readonly enableAuto?: boolean },
  ) {
    const actionKey = options?.enableAuto ? "switch-to-auto" : `fallback:${option.instanceId}`;
    setPendingAction(actionKey);
    setError(null);
    void Haptics.selectionAsync();
    try {
      if (options?.enableAuto) {
        const settingsResult = await updateServerSettings({
          environmentId,
          input: {
            patch: {
              routingMode: "automatic",
              autoPilotFailover: true,
            },
          },
        });
        if (settingsResult._tag === "Failure") {
          throw Cause.squash(settingsResult.cause);
        }
        onSelectAutoMode?.();
      } else {
        onSwitchModelSelection?.(option.selection);
      }

      const startResult = await startTurn({
        environmentId,
        input: buildUsageLimitFallbackContinueInput({
          threadId: thread.id,
          runId: activeRunId,
          selection: option.selection,
          runtimeMode: projectionThread?.runtimeMode ?? thread.runtimeMode,
          interactionMode: projectionThread?.interactionMode ?? thread.interactionMode,
          providers: serverConfig?.providers,
          ...(options?.enableAuto ? { modelPinned: false } : { modelPinned: true }),
          metadata: makeTurnCommandMetadata(),
        }),
      });
      if (startResult._tag === "Failure") {
        throw Cause.squash(startResult.cause);
      }
      onFallbackContinued?.();
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message.trim()
          ? cause.message
          : "Could not switch accounts and continue. Check the connection and try again.",
      );
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <View className="mx-3 mb-2 gap-2.5 rounded-xl border border-warning-foreground/25 bg-background p-3">
      <Text className="text-sm font-t3-medium text-warning-foreground">
        {usageLimitFailureTitle(
          failedRunProviderLabel(projection?.projection.runs.find((run) => run.id === activeRunId)),
        )}
      </Text>
      {thread.runtime.lastError ? (
        <Text selectable className="text-sm text-foreground">
          {thread.runtime.lastError}
        </Text>
      ) : null}
      <Text className="text-sm text-warning-foreground">
        {resetAt
          ? `Usage limit resets ${DateTime.toDateUtc(DateTime.makeUnsafe(resetAt)).toLocaleString()}.`
          : "The provider did not report a reset time. Retry manually when your limit is available."}
      </Text>

      {visibleFallbacks.length > 0 ? (
        <View className="gap-1.5">
          <Text className="text-xs font-t3-medium text-foreground-muted">
            Switch &amp; continue now
          </Text>
          <View className="flex-row flex-wrap gap-2">
            {visibleFallbacks.map((option) => {
              const isSwitchingThis = pendingAction === `fallback:${option.instanceId}`;
              return (
                <Pressable
                  key={`${option.instanceId}:${option.modelSlug}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Continue on ${option.label}`}
                  disabled={pending}
                  onPress={() => void continueWithFallback(option)}
                  className="flex-row items-center gap-1.5 self-start rounded-lg bg-foreground px-3 py-2 active:opacity-75 disabled:opacity-50"
                >
                  <SymbolView
                    name="arrow.left.arrow.right"
                    size={12}
                    tintColorClassName="accent-background"
                    type="monochrome"
                  />
                  <Text className="text-xs font-t3-semibold text-background" numberOfLines={1}>
                    {isSwitchingThis
                      ? `Switching to ${option.accountLabel}...`
                      : `Continue on ${option.label}`}
                  </Text>
                  {option.meterSummary && !isSwitchingThis ? (
                    <Text className="text-2xs text-background/75">{option.meterSummary}</Text>
                  ) : null}
                </Pressable>
              );
            })}
            {fallbackPlan.canSwitchToAuto && fallbackPlan.primaryOption ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Switch to Auto and continue"
                disabled={pending}
                onPress={() =>
                  void continueWithFallback(fallbackPlan.primaryOption!, { enableAuto: true })
                }
                className="flex-row items-center gap-1.5 self-start rounded-lg border border-border bg-subtle px-3 py-2 active:opacity-75 disabled:opacity-50"
              >
                <SymbolView
                  name={{ ios: "sparkles", android: "auto_awesome" }}
                  size={12}
                  tintColorClassName="accent-foreground"
                  type="monochrome"
                />
                <Text className="text-xs font-t3-semibold text-foreground">
                  {pendingAction === "switch-to-auto" ? "Switching to Auto..." : "Switch to Auto"}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      <View className="flex-row flex-wrap gap-2">
        <Pressable
          accessibilityRole="button"
          disabled={pending}
          onPress={() => {
            void (async () => {
              setPendingAction("check-again");
              setError(null);
              void Haptics.selectionAsync();
              try {
                const result = await refreshProviders({
                  environmentId,
                  input: { instanceId: currentInstanceId, releaseHolds: true },
                });
                if (result._tag === "Failure") throw squashAtomCommandFailure(result);
              } catch (cause) {
                setError(
                  cause instanceof Error ? cause.message : "Could not check account status.",
                );
              } finally {
                setPendingAction(null);
              }
            })();
          }}
          className="self-start rounded-lg border border-border bg-subtle px-3 py-2 active:opacity-70 disabled:opacity-50"
        >
          <Text className="text-sm text-foreground">
            {pendingAction === "check-again" ? "Checking…" : "Check again"}
          </Text>
        </Pressable>
        {canSchedule ? (
          <>
            <Pressable
              accessibilityRole="button"
              disabled={pending}
              onPress={() => void toggle("resume")}
              className="self-start rounded-lg bg-subtle px-3 py-2 active:opacity-70"
            >
              <Text className="text-sm text-foreground">
                {scheduled ? "Cancel auto-resume" : "Resume at reset"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={pending || (!snoozed && Date.parse(resetAt!) <= Date.now())}
              onPress={() => void toggle("snooze")}
              className="self-start rounded-lg bg-subtle px-3 py-2 active:opacity-70"
            >
              <Text className="text-sm text-foreground">
                {snoozed ? "Wake now" : "Snooze until reset"}
              </Text>
            </Pressable>
          </>
        ) : null}
      </View>
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-destructive">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
