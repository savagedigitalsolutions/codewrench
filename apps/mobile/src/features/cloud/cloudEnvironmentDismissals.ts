import { loadPreferences, updatePreferences } from "../../persistence/imperative";

/**
 * Environments the signed-in account explicitly removed from this device, so
 * automatic account-environment sync respects the user's choice instead of
 * immediately re-adding them. Re-connecting the environment clears the entry.
 */
export async function getDismissedCloudEnvironments(
  accountId: string,
): Promise<ReadonlySet<string>> {
  const preferences = await loadPreferences();
  return new Set(preferences.dismissedCloudEnvironmentsByAccount?.[accountId] ?? []);
}

export async function markCloudEnvironmentDismissed(
  accountId: string,
  environmentId: string,
): Promise<void> {
  await updatePreferences((current) => {
    const byAccount = current.dismissedCloudEnvironmentsByAccount ?? {};
    const existing = byAccount[accountId] ?? [];
    if (existing.includes(environmentId)) {
      return {};
    }
    return {
      dismissedCloudEnvironmentsByAccount: {
        ...byAccount,
        [accountId]: [...existing, environmentId],
      },
    };
  });
}

export async function clearCloudEnvironmentDismissal(
  accountId: string,
  environmentId: string,
): Promise<void> {
  await updatePreferences((current) => {
    const byAccount = current.dismissedCloudEnvironmentsByAccount ?? {};
    const existing = byAccount[accountId] ?? [];
    if (!existing.includes(environmentId)) {
      return {};
    }
    const next = existing.filter((id) => id !== environmentId);
    const nextByAccount: Record<string, ReadonlyArray<string>> = { ...byAccount };
    if (next.length === 0) {
      delete nextByAccount[accountId];
    } else {
      nextByAccount[accountId] = next;
    }
    return {
      dismissedCloudEnvironmentsByAccount: nextByAccount,
    };
  });
}
