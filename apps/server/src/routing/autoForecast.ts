import type { ModelSelection, ServerProvider } from "@t3tools/contracts";
import { accountMeter, accountLabel } from "@t3tools/shared/accountMeters";

import type { AccountPick } from "./autoPilot.ts";

const nameOf = (provider: ServerProvider | undefined, instanceId: string) =>
  accountLabel(instanceId, provider?.displayName);

/**
 * The account half of the composer's Auto forecast: where `pickAccount` would start the thread,
 * and why, in a few words. Reads the same pick the send makes; it never chooses on its own.
 */
export function forecastAccount(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly current: ModelSelection;
  readonly pick: AccountPick | null;
  readonly now: number;
}): { readonly accountName: string; readonly accountReason?: string } {
  const { providers, current, pick, now } = input;
  const from = providers.find((provider) => provider.instanceId === current.instanceId);
  const fromMeter = from ? accountMeter(from, now, current.model) : null;
  const fromUsed = fromMeter?.usedPercent ?? null;
  if (pick && pick.selection.instanceId !== current.instanceId) {
    const to = providers.find((provider) => provider.instanceId === pick.selection.instanceId);
    const fromName = nameOf(from, current.instanceId);
    // If a shorter window (such as the 5-hour session cap) locked out the account while weekly use
    // is still low, prefer the pick's explanation over a misleading low weekly percentage.
    const sessionLocked = fromMeter?.lockedOut === true && (fromUsed === null || fromUsed < 90);
    const reason =
      !sessionLocked && fromUsed !== null
        ? `${fromName} at ${fromUsed}% this week`
        : (pick.why ?? `${fromName} is not available`);
    return { accountName: nameOf(to, pick.selection.instanceId), accountReason: reason };
  }
  return {
    accountName: nameOf(from, current.instanceId),
    ...(fromUsed !== null ? { accountReason: `${fromUsed}% used this week` } : {}),
  };
}
