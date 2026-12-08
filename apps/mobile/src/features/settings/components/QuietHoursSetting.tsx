import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import {
  DEFAULT_NOTIFY_QUIET_HOURS_END,
  DEFAULT_NOTIFY_QUIET_HOURS_START,
} from "@t3tools/contracts/settings";
import { useState } from "react";
import { Platform, Pressable } from "react-native";

import { SymbolView } from "../../../components/AppSymbol";
import { AppText as Text } from "../../../components/AppText";
import type { Preferences } from "../../../persistence/mobile-preferences";
import { formatTime } from "./ScheduleFields";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

type QuietHours = NonNullable<Preferences["notifyQuietHours"]>;

function pickerDate(value: string): Date {
  const [hours, minutes] = value.split(":").map(Number);
  const date = new Date();
  date.setHours(hours ?? 0, minutes ?? 0, 0, 0);
  return date;
}

const clockTime = (date: Date) =>
  `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

/**
 * Hours when finished threads stay silent on this phone, read on the phone's own clock.
 * Questions, approvals and failures still come through.
 */
export function QuietHoursSetting(props: {
  readonly value: Preferences["notifyQuietHours"] | undefined;
  readonly disabled: boolean;
  readonly onChange: (value: QuietHours | null) => void;
}) {
  const [editing, setEditing] = useState<"start" | "end" | null>(null);
  const quiet = props.value ?? null;
  return (
    <SettingsSection title="Quiet hours">
      <SettingsSwitchRow
        icon="moon"
        label="Quiet hours"
        subtitle={
          quiet
            ? `Finished threads stay silent from ${formatTime(quiet.start)} to ${formatTime(quiet.end)}. Questions, approvals and failures still come through.`
            : "Keep finished threads silent overnight."
        }
        disabled={props.disabled}
        value={quiet !== null}
        onValueChange={(enabled) => {
          setEditing(null);
          props.onChange(
            enabled
              ? { start: DEFAULT_NOTIFY_QUIET_HOURS_START, end: DEFAULT_NOTIFY_QUIET_HOURS_END }
              : null,
          );
        }}
      />
      {quiet
        ? (["start", "end"] as const).map((edge) => (
            <QuietHoursTimeRow
              key={edge}
              label={edge === "start" ? "Starts" : "Ends"}
              value={quiet[edge]}
              open={editing === edge}
              disabled={props.disabled}
              onToggle={() => setEditing((current) => (current === edge ? null : edge))}
              onDismiss={() => setEditing(null)}
              onChange={(time) => props.onChange({ ...quiet, [edge]: time })}
            />
          ))
        : null}
    </SettingsSection>
  );
}

function QuietHoursTimeRow(props: {
  readonly label: string;
  readonly value: string;
  readonly open: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly onDismiss: () => void;
  readonly onChange: (time: string) => void;
}) {
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${props.label}, ${formatTime(props.value)}`}
        disabled={props.disabled}
        onPress={props.onToggle}
        className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
      >
        <Text className="text-lg text-foreground android:text-base">{props.label}</Text>
        <Text className="min-w-0 flex-1 text-right text-base text-foreground-muted">
          {formatTime(props.value)}
        </Text>
        <SymbolView
          name="chevron.right"
          size={14}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      </Pressable>
      {props.open ? (
        <DateTimePicker
          value={pickerDate(props.value)}
          mode="time"
          display={Platform.OS === "ios" ? "spinner" : "default"}
          onDismiss={props.onDismiss}
          onValueChange={(_, selected) => {
            // Android's dialog closes itself on a choice; iOS keeps its spinner open.
            if (Platform.OS === "android") props.onDismiss();
            props.onChange(clockTime(selected));
          }}
        />
      ) : null}
    </>
  );
}
