import { ConnectionTraceId } from "./ConnectionTraceId";
import { SymbolView } from "../../components/AppSymbol";
import { connectionStatusText } from "@t3tools/client-runtime/connection";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useEffect, useState } from "react";
import { Platform, Alert, Pressable, View } from "react-native";
import Animated, { FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";

import { AppText as Text } from "../../components/AppText";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { MaterialButton } from "../../components/MaterialButton";
import { MaterialIconButton } from "../../components/MaterialIconButton";
import { ThemedSwitch } from "../../components/ThemedSwitch";
import { cn } from "../../lib/cn";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { serverEnvironment } from "../../state/server";
import { ConnectionFormField } from "./ConnectionFormField";
import { ConnectionStatusDot } from "./ConnectionStatusDot";

function connectionStatusLabel(
  environment: ConnectedEnvironmentSummary,
  opensDetails: boolean,
): string | null {
  if (!environment.isEnabled && environment.connectionState !== "unsupported") {
    return "Off";
  }
  if (!environment.isRelayManaged && environment.credentialRejected === true) {
    return opensDetails
      ? "Pairing expired — tap to re-pair"
      : "Pairing expired — enter a new pairing code or link below";
  }
  return connectionStatusText({
    phase: environment.connectionState,
    error: environment.connectionError,
    traceId: environment.connectionErrorTraceId,
  });
}

export function ConnectionEnvironmentRow(props: {
  readonly environment: ConnectedEnvironmentSummary;
  readonly expanded: boolean;
  readonly opensDetails?: boolean;
  readonly onToggle: () => void;
  readonly onPairAgain?: (
    environmentId: EnvironmentId,
    pairingCode: string,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly onReconnect: (environmentId: EnvironmentId) => void;
  readonly onRemove: (environmentId: EnvironmentId) => void;
  readonly onSetEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  readonly onUpdate: (
    environmentId: EnvironmentId,
    updates: { readonly label: string; readonly displayUrl: string },
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly onLoadAccessServiceToken?: (
    environmentId: EnvironmentId,
  ) => Promise<
    AtomCommandResult<{ readonly clientId: string; readonly hasSecret: true } | null, unknown>
  >;
  readonly onSaveAccessServiceToken?: (
    environmentId: EnvironmentId,
    input: { readonly clientId?: string; readonly clientSecret?: string; readonly clear?: boolean },
  ) => Promise<AtomCommandResult<unknown, unknown>>;
}) {
  const [label, setLabel] = useState(props.environment.environmentLabel);
  const [url, setUrl] = useState(props.environment.displayUrl);
  const [pairingCode, setPairingCode] = useState("");
  const [pairingPending, setPairingPending] = useState(false);
  const [accessClientId, setAccessClientId] = useState("");
  const [accessClientSecret, setAccessClientSecret] = useState("");
  const [accessSecretIsSaved, setAccessSecretIsSaved] = useState(false);
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(props.environment.environmentId),
  );
  const unsupported = props.environment.connectionState === "unsupported";
  const enabled = props.environment.isEnabled && !unsupported;
  const needsPairAgain =
    enabled &&
    !props.environment.isRelayManaged &&
    props.environment.credentialRejected === true &&
    props.onPairAgain !== undefined;
  const statusLabel = connectionStatusLabel(props.environment, Boolean(props.opensDetails));
  const statusTraceId = enabled ? props.environment.connectionErrorTraceId : null;
  // Unsupported is a compatibility note, not a failure, so it stays muted.
  const hasConnectionFailure =
    enabled &&
    (props.environment.connectionError !== null || props.environment.credentialRejected === true);
  const isRetrying =
    enabled &&
    (props.environment.connectionState === "connecting" ||
      props.environment.connectionState === "reconnecting");
  useEffect(() => {
    if (
      !props.expanded ||
      props.environment.isRelayManaged ||
      props.onLoadAccessServiceToken === undefined
    ) {
      return;
    }
    void props.onLoadAccessServiceToken(props.environment.environmentId).then((result) => {
      if (!AsyncResult.isSuccess(result) || result.value === null) {
        setAccessClientId("");
        setAccessSecretIsSaved(false);
        return;
      }
      setAccessClientId(result.value.clientId);
      setAccessSecretIsSaved(result.value.hasSecret);
      setAccessClientSecret("");
    });
  }, [
    props.environment.environmentId,
    props.environment.isRelayManaged,
    props.expanded,
    props.onLoadAccessServiceToken,
  ]);

  const handlePairAgain = useCallback(async () => {
    const trimmed = pairingCode.trim();
    if (!trimmed || !props.onPairAgain || pairingPending) {
      return;
    }
    setPairingPending(true);
    try {
      const result = await props.onPairAgain(props.environment.environmentId, trimmed);
      if (AsyncResult.isFailure(result)) {
        const error = Cause.squash(result.cause);
        Alert.alert(
          "Could not re-pair environment",
          error instanceof Error ? error.message : "The pairing code or link was not accepted.",
        );
        return;
      }
      setPairingCode("");
    } finally {
      setPairingPending(false);
    }
  }, [pairingCode, pairingPending, props]);

  const handleSave = useCallback(async () => {
    const result = await props.onUpdate(props.environment.environmentId, {
      label: label.trim(),
      displayUrl: url.trim(),
    });
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause);
      Alert.alert(
        "Could not update environment",
        error instanceof Error ? error.message : "The environment could not be updated.",
      );
      return;
    }
    if (props.onSaveAccessServiceToken !== undefined && !props.environment.isRelayManaged) {
      const accessResult = await props.onSaveAccessServiceToken(props.environment.environmentId, {
        clientId: accessClientId,
        clientSecret: accessClientSecret,
        clear:
          accessClientId.trim() === "" && accessClientSecret.trim() === "" && accessSecretIsSaved,
      });
      if (AsyncResult.isFailure(accessResult)) {
        const error = Cause.squash(accessResult.cause);
        Alert.alert(
          "Could not save Cloudflare Access",
          error instanceof Error ? error.message : "The Access token could not be saved.",
        );
        return;
      }
      setAccessClientSecret("");
      setAccessSecretIsSaved(
        accessClientId.trim() !== "" && (accessClientSecret.trim() !== "" || accessSecretIsSaved),
      );
    }
    props.onToggle();
  }, [accessClientId, accessClientSecret, accessSecretIsSaved, label, url, props]);

  return (
    <Animated.View layout={LinearTransition.duration(250)} className="bg-grouped-card">
      <Pressable
        className="flex-row items-center gap-3 px-4 py-3.5 active:opacity-70"
        accessibilityRole="button"
        accessibilityLabel={
          props.opensDetails ? `Manage ${props.environment.environmentLabel}` : undefined
        }
        onPress={props.onToggle}
      >
        <View className="flex-1 gap-0.5">
          <View className="flex-row items-center gap-1.5">
            <ConnectionStatusDot
              state={enabled || unsupported ? props.environment.connectionState : "available"}
              pulse={isRetrying}
              size={8}
            />
            <EnvironmentMachineSymbol
              kind={resolveEnvironmentMachineKind(serverConfig)}
              size={14}
              tintColorClassName="accent-foreground-muted"
            />
            <Text
              className="min-w-0 flex-shrink text-base font-t3-bold leading-snug text-foreground"
              numberOfLines={1}
            >
              {props.environment.environmentLabel}
            </Text>
          </View>
          {!props.environment.isRelayManaged && props.environment.displayUrl.trim() ? (
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {props.environment.displayUrl}
            </Text>
          ) : null}
          {statusLabel ? (
            <Text
              className={cn(
                "text-xs",
                hasConnectionFailure ? "text-danger-foreground" : "text-foreground-muted",
              )}
              numberOfLines={props.expanded ? undefined : 1}
              selectable={props.expanded}
            >
              {statusLabel}
              {statusTraceId ? (
                <ConnectionTraceId
                  traceId={statusTraceId}
                  tone={hasConnectionFailure ? "danger" : "muted"}
                  activation="longPress"
                />
              ) : null}
            </Text>
          ) : null}
        </View>

        <ThemedSwitch
          style={{ alignSelf: "center" }}
          disabled={unsupported}
          onValueChange={(next) => props.onSetEnabled(props.environment.environmentId, next)}
          value={enabled}
        />
        <SymbolView
          name={props.opensDetails ? "chevron.right" : "chevron.down"}
          size={12}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
          style={{
            transform: [{ rotate: props.expanded ? "180deg" : "0deg" }],
          }}
        />
      </Pressable>

      {props.expanded ? (
        <Animated.View
          entering={FadeIn.duration(200)}
          exiting={FadeOut.duration(150)}
          className="gap-3 px-4 pb-4"
        >
          {needsPairAgain ? (
            <View className="gap-2.5 rounded-[16px] border border-danger-border bg-subtle p-3">
              <ConnectionFormField
                label="New pairing code or link"
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="Paste pairing code or link"
                value={pairingCode}
                onChangeText={setPairingCode}
                onSubmitEditing={() => {
                  void handlePairAgain();
                }}
              />
              {Platform.OS === "android" ? (
                <MaterialButton
                  label={pairingPending ? "Pairing…" : "Pair Again"}
                  tone="primary"
                  fullWidth
                  disabled={!pairingCode.trim() || pairingPending}
                  onPress={() => {
                    void handlePairAgain();
                  }}
                />
              ) : (
                <Pressable
                  className="min-h-[42px] flex-row items-center justify-center gap-1.5 rounded-[14px] bg-primary px-3.5 py-2.5 active:opacity-70 disabled:opacity-40"
                  disabled={!pairingCode.trim() || pairingPending}
                  onPress={() => {
                    void handlePairAgain();
                  }}
                >
                  <SymbolView
                    name="key.fill"
                    size={13}
                    tintColorClassName="accent-primary-foreground"
                    type="monochrome"
                  />
                  <Text className="text-xs font-t3-bold tracking-[0.8px] uppercase text-primary-foreground">
                    {pairingPending ? "Pairing…" : "Pair Again"}
                  </Text>
                </Pressable>
              )}
            </View>
          ) : null}

          {props.environment.isRelayManaged ? (
            <Text className="text-sm text-foreground-muted">
              Managed by CodeWrench Connect. Tunnel details update automatically.
            </Text>
          ) : (
            <>
              <ConnectionFormField
                label="Label"
                autoCapitalize="words"
                autoCorrect={false}
                placeholder="My MacBook"
                value={label}
                onChangeText={setLabel}
              />

              <ConnectionFormField
                label="URL"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholder="192.168.1.100:8080"
                value={url}
                onChangeText={setUrl}
              />

              <ConnectionFormField
                label="Cloudflare Access client ID"
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="Optional"
                value={accessClientId}
                onChangeText={setAccessClientId}
              />

              <ConnectionFormField
                label="Cloudflare Access client secret"
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={
                  accessSecretIsSaved ? "Stored secret, enter a new value to replace" : "Optional"
                }
                secureTextEntry
                value={accessClientSecret}
                onChangeText={setAccessClientSecret}
              />
            </>
          )}

          {Platform.OS === "android" ? (
            <View className="flex-row items-center justify-end gap-2">
              {props.environment.isRelayManaged ? null : (
                <View className="flex-1">
                  <MaterialButton
                    label="Save"
                    tone="primary"
                    fullWidth
                    onPress={() => {
                      void handleSave();
                    }}
                  />
                </View>
              )}
              <MaterialIconButton
                accessibilityLabel="Reconnect environment"
                icon="arrow.clockwise"
                variant="tonal"
                disabled={!enabled}
                onPress={() => props.onReconnect(props.environment.environmentId)}
              />
              <MaterialIconButton
                accessibilityLabel="Remove environment"
                icon="trash"
                variant="danger"
                onPress={() => props.onRemove(props.environment.environmentId)}
              />
            </View>
          ) : (
            <View className="flex-row justify-end gap-2">
              {props.environment.isRelayManaged ? null : (
                <Pressable
                  className="min-h-[42px] flex-1 flex-row items-center justify-center gap-1.5 rounded-[14px] bg-primary px-3.5 py-2.5 active:opacity-70"
                  onPress={handleSave}
                >
                  <SymbolView
                    name="checkmark"
                    size={13}
                    tintColorClassName="accent-primary-foreground"
                    type="monochrome"
                  />
                  <Text className="text-xs font-t3-bold tracking-[0.8px] uppercase text-primary-foreground">
                    Save
                  </Text>
                </Pressable>
              )}

              <Pressable
                className="h-[42px] w-[42px] items-center justify-center rounded-[14px] border border-input-border bg-input active:opacity-70 disabled:opacity-40"
                disabled={!enabled}
                onPress={() => props.onReconnect(props.environment.environmentId)}
              >
                <SymbolView
                  name="arrow.clockwise"
                  size={14}
                  tintColorClassName="accent-icon-subtle"
                  type="monochrome"
                />
              </Pressable>

              <Pressable
                className="h-[42px] w-[42px] items-center justify-center rounded-[14px] border border-danger-border bg-danger active:opacity-70"
                onPress={() => props.onRemove(props.environment.environmentId)}
              >
                <SymbolView
                  name="trash"
                  size={14}
                  tintColorClassName="accent-danger-foreground"
                  type="monochrome"
                />
              </Pressable>
            </View>
          )}
        </Animated.View>
      ) : null}
    </Animated.View>
  );
}
