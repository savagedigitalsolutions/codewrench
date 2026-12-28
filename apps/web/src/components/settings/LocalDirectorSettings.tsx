import type {
  DesktopLocalDirectorPermissionKind,
  DesktopLocalDirectorStatus,
  SnapShotKeyChord,
} from "@t3tools/contracts";
import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import { CheckCircle2Icon, ShieldAlertIcon } from "lucide-react";
import { useCallback, useEffect, useState, type KeyboardEvent } from "react";

import { formatShortcutLabel } from "../../keybindings";
import { isMacPlatform } from "../../lib/utils";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { keybindingFromKeyboardEvent } from "./KeybindingsSettings.logic";
import { SettingsRow } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

interface PermissionRow {
  readonly kind: DesktopLocalDirectorPermissionKind;
  readonly label: string;
  readonly detail: string;
  readonly granted: boolean;
  readonly actionLabel: string;
}

/**
 * In-app opt-in toggle, shortcut recorder, and guided permission checklist
 * for Local Director voice editing. Desktop app only.
 */
export function LocalDirectorSettings() {
  const hostControl = window.desktopBridge?.hostControl;
  const isMac = isMacPlatform(navigator.platform);
  const enabled = useScopedSettings((settings) => settings.localDirectorEnabled);
  const shortcut = useScopedSettings((settings) => settings.localDirectorShortcut);
  const updateSettings = useUpdateScopedSettings();
  const shortcutLabel = formatShortcutLabel(shortcut, navigator.platform);

  const [status, setStatus] = useState<DesktopLocalDirectorStatus | null>(null);
  const [recording, setRecording] = useState(false);
  const [recordError, setRecordError] = useState<string | null>(null);
  const [revokedNotice, setRevokedNotice] = useState(false);

  const refresh = useCallback(() => {
    const read = hostControl?.getLocalDirectorStatus;
    if (!read) return;
    void read()
      .then((next) => setStatus(next))
      .catch(() => undefined);
  }, [hostControl]);

  useEffect(() => {
    if (!hostControl?.getLocalDirectorStatus) return;
    const settle = setTimeout(refresh, 150);
    window.addEventListener("focus", refresh);
    return () => {
      clearTimeout(settle);
      window.removeEventListener("focus", refresh);
    };
  }, [hostControl, refresh]);

  const missingMacPermission = Boolean(
    isMac &&
    status &&
    (enabled || status.enabled) &&
    (!status.permissions.accessibility ||
      !status.permissions.screenRecording ||
      !status.permissions.microphone),
  );

  // Poll gently while the user is flipping switches in System Settings so each badge turns green live.
  useEffect(() => {
    if (!missingMacPermission) return;
    const interval = setInterval(refresh, 1_500);
    return () => clearInterval(interval);
  }, [missingMacPermission, refresh]);

  if (!hostControl?.getLocalDirectorStatus) return null;

  const effectiveEnabled = enabled || Boolean(status?.enabled);
  const editorName = isMac ? "TextEdit" : "Notepad";

  const recordShortcut = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording || event.key === "Tab" || event.repeat) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      setRecording(false);
      return;
    }
    if (["Shift", "Meta", "OS", "Control", "Alt", "AltGraph"].includes(event.key)) return;
    if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      setRecordError("Add Option, Control, Shift or Command to the shortcut.");
      return;
    }
    const input = keybindingFromKeyboardEvent(event, navigator.platform);
    const next = input ? parseKeybindingShortcut(input) : null;
    if (!next) return;
    setRecording(false);
    setRecordError(null);
    updateSettings({ localDirectorShortcut: next as SnapShotKeyChord });
    setTimeout(refresh, 250);
  };

  const permissions: PermissionRow[] =
    isMac && status
      ? [
          {
            kind: "accessibility",
            label: "Accessibility",
            detail: `Lets Local Director type into ${editorName}.`,
            granted: status.permissions.accessibility,
            actionLabel: "Open Settings",
          },
          {
            kind: "screen-recording",
            label: "Screen Recording",
            detail: "Verifies the active window title stays pinned to your blank document.",
            granted: status.permissions.screenRecording,
            actionLabel: "Open Settings",
          },
          {
            kind: "microphone",
            label: "Microphone",
            detail: "Captures local speech while the red banner is visible.",
            granted: status.permissions.microphone,
            actionLabel: "Allow",
          },
        ]
      : [];

  const shortcutUnavailable =
    effectiveEnabled && status !== null && status.supported && !status.shortcutRegistered
      ? `${shortcutLabel} is used by another app. Record a different shortcut.`
      : null;

  return (
    <>
      <SettingsRow
        {...searchableSetting("local-director")}
        description={`Voice-edit a blank ${editorName} document with local speech. Press ${shortcutLabel} to start, Esc to stop.`}
        control={
          <Switch
            checked={effectiveEnabled}
            onCheckedChange={(checked) => {
              setRevokedNotice(false);
              updateSettings({ localDirectorEnabled: checked });
              setTimeout(refresh, 250);
            }}
            aria-label="Local Director"
          />
        }
      />

      {effectiveEnabled ? (
        <>
          <SettingsRow
            {...searchableSetting("local-director-shortcut")}
            description={
              recordError ??
              shortcutUnavailable ??
              "Global shortcut to start or stop Local Director from any app."
            }
            control={
              <Button
                size="xs"
                variant={recording ? "default" : "outline"}
                onClick={() => {
                  setRecordError(null);
                  setRecording((current) => !current);
                }}
                onKeyDown={recordShortcut}
                onBlur={() => setRecording(false)}
              >
                {recording ? "Press keys…" : shortcutLabel}
              </Button>
            }
          />

          {isMac && permissions.length > 0 ? (
            <SettingsRow
              title="Mac permissions"
              description={
                missingMacPermission
                  ? "Turn on each permission below so Local Director can verify and edit your blank TextEdit document."
                  : "All Mac permissions are ready."
              }
              control={
                <div className="flex w-full flex-col gap-2 sm:w-80">
                  {permissions.map((perm) => (
                    <div
                      key={perm.kind}
                      className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/25 px-3 py-2"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        {perm.granted ? (
                          <CheckCircle2Icon className="size-4 shrink-0 text-success" />
                        ) : (
                          <ShieldAlertIcon className="size-4 shrink-0 text-warning" />
                        )}
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-foreground">{perm.label}</div>
                          <div className="truncate text-2xs text-muted-foreground">
                            {perm.granted ? "Allowed" : perm.detail}
                          </div>
                        </div>
                      </div>
                      {!perm.granted ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            void hostControl
                              .openLocalDirectorPermission?.(perm.kind)
                              .finally(refresh);
                          }}
                        >
                          {perm.actionLabel}
                        </Button>
                      ) : null}
                    </div>
                  ))}
                </div>
              }
            />
          ) : null}

          <SettingsRow
            title="Local Director controls"
            description={
              revokedNotice
                ? "Saved approval cleared. You will be asked again next time you start."
                : `Check setup or clear saved ${editorName} approval (including optional tools).`
            }
            control={
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={status !== null && !status.supported}
                  onClick={() => {
                    void hostControl.startLocalDirector?.();
                  }}
                >
                  Check / Start
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    void hostControl.revokeLocalDirectorTrust?.().then(() => {
                      setRevokedNotice(true);
                      refresh();
                    });
                  }}
                >
                  Reset approval
                </Button>
              </div>
            }
          />
        </>
      ) : null}
    </>
  );
}
