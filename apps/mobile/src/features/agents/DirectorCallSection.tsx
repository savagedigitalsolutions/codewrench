import type { EnvironmentId } from "@t3tools/contracts";
import { View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { ActionButton } from "../settings/components/ActionButton";
import { SettingsSection } from "../settings/components/SettingsSection";
import { useMobileDirectorCall } from "../voice/mobileDirectorCallContext";

/**
 * Agents screen shortcut to the app-wide conversational Voice Director call.
 * Launches the same live call overlay available from Home and the Director screen.
 */
export function DirectorCallSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
}) {
  const directorCall = useMobileDirectorCall();
  const isThisEnvActive = directorCall.active && directorCall.environmentId === props.environmentId;

  return (
    <SettingsSection title="Call Director">
      <View className="gap-3 p-4">
        <Text className="text-xs text-foreground-muted">
          {props.connected
            ? "Start a live hands-free voice call with the Director. Ask what needs attention, open sign-ins or visuals on screen, and confirm board changes while staying on the call."
            : `Reconnect ${props.label} to call the Director.`}
        </Text>
        {directorCall.error ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {directorCall.error}
          </Text>
        ) : null}

        {isThisEnvActive ? (
          <View className="flex-row gap-2">
            <View className="flex-1">
              <ActionButton
                label="Open Live Call"
                tone="primary"
                onPress={() => directorCall.setMinimized(false)}
              />
            </View>
            <View className="flex-1">
              <ActionButton
                label="Hang Up"
                tone="danger"
                onPress={() => void directorCall.hangUp()}
              />
            </View>
          </View>
        ) : (
          <ActionButton
            label={directorCall.active ? "Switch Call Here" : "Call Director"}
            tone="primary"
            disabled={!props.connected}
            onPress={() =>
              void directorCall.startCall({
                environmentId: props.environmentId,
                label: props.label,
              })
            }
          />
        )}
      </View>
    </SettingsSection>
  );
}
