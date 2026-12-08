import type { Preferences } from "../../../persistence/mobile-preferences";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

export type NotificationEventKey =
  | "notifyOnApproval"
  | "notifyOnInput"
  | "notifyOnFailure"
  | "notifyOnDirectorAsk"
  | "notifyOnCompletion";

const EVENTS: ReadonlyArray<{
  readonly key: NotificationEventKey;
  readonly label: string;
  readonly subtitle: string;
  readonly icon:
    | "hammer"
    | "text.bubble"
    | "person.crop.circle"
    | "exclamationmark.triangle"
    | "checkmark.circle";
}> = [
  {
    key: "notifyOnApproval",
    label: "Approvals",
    subtitle: "An agent asks to run a command or edit files.",
    icon: "hammer",
  },
  {
    key: "notifyOnInput",
    label: "Questions",
    subtitle: "An agent asks you something.",
    icon: "text.bubble",
  },
  {
    key: "notifyOnDirectorAsk",
    label: "Director asks you something",
    subtitle: "The Director has a question or needs your OK.",
    icon: "person.crop.circle",
  },
  {
    key: "notifyOnFailure",
    label: "Failures and usage limits",
    subtitle: "A run stopped with an error or hit a plan limit.",
    icon: "exclamationmark.triangle",
  },
  {
    key: "notifyOnCompletion",
    label: "Finished threads",
    subtitle: "A run finished. The length below decides which ones.",
    icon: "checkmark.circle",
  },
];

/** Which agent events push to this phone. Each is on until turned off. */
export function NotificationEventsSetting(props: {
  readonly preferences: Preferences | null;
  readonly disabled: boolean;
  readonly onChange: (key: NotificationEventKey, enabled: boolean) => void;
}) {
  return (
    <SettingsSection title="Notify me about">
      {EVENTS.map((event) => (
        <SettingsSwitchRow
          key={event.key}
          icon={event.icon}
          label={event.label}
          subtitle={event.subtitle}
          disabled={props.disabled || props.preferences === null}
          value={props.preferences?.[event.key] !== false}
          onValueChange={(enabled) => props.onChange(event.key, enabled)}
        />
      ))}
    </SettingsSection>
  );
}
