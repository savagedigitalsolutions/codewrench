import type { DesktopComputerTrustStatus } from "@t3tools/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { computerTrustControl, computerTrustDescription } from "./ComputerTrustSettings.logic";
import { SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { searchableSetting } from "./settingsSearch";

/**
 * Trust This Computer for the server the settings page is showing. The switch only asks: the desktop
 * app shows its own dialog, and a click there is what turns it on. Desktop app only.
 */
export function ComputerTrustSettings() {
  const bridge = window.desktopBridge?.hostControl;
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId;
  const [answer, setAnswer] = useState<{
    readonly environmentId: string;
    readonly status: DesktopComputerTrustStatus | null;
  } | null>(null);
  // An answer about the server shown before says nothing about this one.
  const status = answer?.environmentId === environmentId ? answer?.status : null;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // Only the newest answer counts, so one for the server shown before cannot replace it.
  const latest = useRef(0);

  const run = useCallback((id: string, read: () => Promise<DesktopComputerTrustStatus | null>) => {
    const turn = ++latest.current;
    return read().then(
      (next) => {
        if (turn !== latest.current) return;
        setAnswer({ environmentId: id, status: next });
        setFailed(false);
      },
      () => {
        if (turn === latest.current) setFailed(true);
      },
    );
  }, []);

  useEffect(() => {
    const read = bridge?.getComputerTrust;
    if (!read || !environmentId) return;
    const refresh = () => void run(environmentId, () => read({ environmentId }));
    refresh();
    window.addEventListener("focus", refresh);
    const stopListening = bridge.onComputerTrustChanged?.(refresh);
    return () => {
      latest.current += 1;
      stopListening?.();
      window.removeEventListener("focus", refresh);
    };
  }, [bridge, environmentId, run]);

  if (!bridge?.getComputerTrust || !bridge.requestComputerTrust || !bridge.revokeComputerTrust) {
    return null;
  }
  if (!environment || !environmentId || !status) return null;
  const { getComputerTrust, requestComputerTrust, revokeComputerTrust } = bridge;

  // Closing the dialog also refreshes on focus, maybe before the change is saved, so read it again after.
  const change = async (act: () => Promise<unknown>) => {
    setBusy(true);
    const worked = await act().then(
      () => true,
      () => false,
    );
    await run(environmentId, () => getComputerTrust({ environmentId }));
    if (!worked) setFailed(true);
    setBusy(false);
  };
  const { turnOff, toggle } = computerTrustControl(status);

  return (
    <SettingsRow
      {...searchableSetting("trust-this-computer")}
      description={computerTrustDescription(status, environment.label)}
      status={failed ? "That did not work. Try again." : undefined}
      control={
        <div className="flex items-center gap-2">
          {status.others > 0 ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void change(() => revokeComputerTrust({}))}
            >
              Turn Off Everywhere
            </Button>
          ) : null}
          {turnOff ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void change(() => revokeComputerTrust({ environmentId }))}
            >
              Turn Off
            </Button>
          ) : null}
          {toggle ? (
            <Switch
              checked={toggle.checked}
              disabled={busy || !toggle.usable}
              onCheckedChange={(checked) =>
                void change(() =>
                  checked
                    ? requestComputerTrust({
                        environmentId,
                        label: environment.label.slice(0, 200),
                      })
                    : revokeComputerTrust({ environmentId }),
                )
              }
              aria-label="Trust This Computer"
            />
          ) : null}
        </div>
      }
    />
  );
}
