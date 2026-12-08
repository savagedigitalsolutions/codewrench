import type { EnvironmentId } from "@t3tools/contracts";
import {
  accountMeter,
  isMeteredAccount,
  isTrackedElsewhere,
  meterLabel,
  type AccountMeter,
} from "@t3tools/shared/accountMeters";
import { formatResetPhrase } from "@t3tools/shared/usageLimits";
import { useId, useMemo } from "react";

import { useNowMinute } from "../../../hooks/useNowMinute";
import { useServerConfigs } from "../../../state/entities";
import { Skeleton } from "../../ui/skeleton";
import { titleCaseLabel } from "./calmInbox.logic";

/**
 * Where an account with no number shows its use, from the label its provider reports
 * ("ChatGPT usage"): the meter's status ("Shown in ChatGPT") and the link ("Open ChatGPT Usage").
 */
function elsewhereWording(label: string): { status: string; link: string } {
  const page = titleCaseLabel(label.trim()) || "Usage Page";
  const site = page.replace(/\s+Usage$/u, "") || page;
  return { status: `Shown in ${site}`, link: `Open ${page}` };
}

/** What a meter says about its number, in words, so colour is never the only signal. */
function meterStatus(meter: AccountMeter): string {
  if (meter.lockedOut) return "Locked Out";
  if (meter.usedPercent === null && meter.trackedElsewhere)
    return elsewhereWording(meter.trackedElsewhere.label).status;
  if (meter.usedPercent === null) return "Unknown";
  return `${meter.usedPercent}% Used`;
}

/**
 * Weekly use and reset time for each subscription account the agents run on (Claude 1, Claude 2,
 * ChatGPT (Codex), Antigravity), read from the usage the server already reports for each provider.
 * A ChatGPT plan shared with Codex reports no number; it is still listed, with a link to where its
 * use is shown, so the account is never silently missing. Amber
 * at 80%, the line where the Director starts moving department owners to the other account; red
 * at 95% or when the account is locked out.
 */
export function AccountMeters({ environmentId }: { environmentId: EnvironmentId | null }) {
  const id = useId();
  const configs = useServerConfigs();
  const config = environmentId ? (configs.get(environmentId) ?? null) : null;
  const nowMinute = useNowMinute();
  const meters = useMemo(() => {
    const now = Date.parse(`${nowMinute}:00Z`);
    return (config?.providers ?? [])
      .filter((provider) => isMeteredAccount(provider) || isTrackedElsewhere(provider))
      .map((provider) => accountMeter(provider, Number.isFinite(now) ? now : Date.now()))
      .filter((meter): meter is AccountMeter => meter !== null);
  }, [config, nowMinute]);
  const now = Date.parse(`${nowMinute}:00Z`);

  return (
    <section data-wb-account-meters="" aria-labelledby={`${id}-meters`}>
      <h3 id={`${id}-meters`}>Account Limits This Week</h3>
      {config === null ? (
        <div data-wb-account-meter-list="" aria-busy="true">
          <Skeleton className="h-10" />
          <Skeleton className="h-10" />
        </div>
      ) : meters.length === 0 ? (
        <p data-wb-account-meter-empty="">
          No Claude, ChatGPT (Codex) or Antigravity plan accounts are signed in.
        </p>
      ) : (
        <ul data-wb-account-meter-list="">
          {meters.map((meter) => {
            const name = meterLabel(meter);
            const elsewhere = meter.usedPercent === null ? meter.trackedElsewhere : null;
            return (
              <li
                key={meter.instanceId}
                data-tone={meter.tone}
                data-full={meter.lockedOut || undefined}
              >
                <div data-wb-account-meter-label="">
                  <span>{name}</span>
                  <strong>{meterStatus(meter)}</strong>
                </div>
                {!elsewhere && (
                  <div
                    role="meter"
                    aria-label={`${name} Weekly Use`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    {...(meter.usedPercent !== null
                      ? { "aria-valuenow": meter.usedPercent }
                      : { "aria-valuetext": "Unknown" })}
                    data-wb-account-meter-bar=""
                  >
                    <span style={{ width: `${meter.usedPercent ?? 0}%` }} />
                  </div>
                )}
                <small>
                  {elsewhere ? (
                    <a href={elsewhere.url} target="_blank" rel="noreferrer">
                      {elsewhereWording(elsewhere.label).link}
                    </a>
                  ) : meter.resetsAt ? (
                    formatResetPhrase(meter.resetsAt, Number.isFinite(now) ? now : Date.now())
                  ) : (
                    "Reset Time Unknown"
                  )}
                </small>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
