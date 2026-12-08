import { useEffect, useMemo } from "react";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { restoreAccountSettings } from "@t3tools/client-runtime/account-sync";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import type { AccountSyncIdentity, EnvironmentId } from "@t3tools/contracts";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useAccountSession } from "~/cloud/accountSessionContext";
import { cloudLinkTarget } from "~/cloud/cloudLinkTarget";
import { usePrimaryCloudLinkState } from "~/cloud/primaryCloudLinkState";
import {
  setAccountSettingsSyncStatus,
  clearAccountSettingsSyncStatus,
} from "~/cloud/accountSettingsSyncState";
import { useEnvironments, type EnvironmentPresentation } from "~/state/environments";
import { readPreparedConnection, usePreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { readDesktopPrimaryBearerToken } from "~/environments/primary/desktopAuth";

const restore = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:account-settings:restore",
  execute: (input: {
    identity: AccountSyncIdentity;
    sourceId: EnvironmentId;
    targetId: EnvironmentId;
    isCurrent: () => boolean;
  }) =>
    Effect.gen(function* () {
      const source = readPreparedConnection(input.sourceId);
      let target = readPreparedConnection(input.targetId);
      if (!source || !target || !input.isCurrent()) return yield* Effect.interrupt;
      if (target.target._tag === "PrimaryConnectionTarget" && window.desktopBridge) {
        const token = yield* Effect.promise(readDesktopPrimaryBearerToken);
        if (token) target = { ...target, httpAuthorization: { _tag: "Bearer", token } };
      }
      return yield* restoreAccountSettings({ ...input, source, target });
    }),
});

export function AccountSettingsSync() {
  const { environments } = useEnvironments();
  if (!window.desktopBridge) return null;
  return (
    <>
      {environments
        .filter((entry) => entry.entry.enabled && cloudLinkTarget(entry.entry) !== null)
        .map((environment) => (
          <RestoreLocal
            key={environment.environmentId}
            environment={environment}
            environments={environments}
          />
        ))}
    </>
  );
}

function RestoreLocal({
  environment,
  environments,
}: {
  readonly environment: EnvironmentPresentation;
  readonly environments: readonly EnvironmentPresentation[];
}) {
  const { identity, isSignedIn } = useAccountSession();
  const userId = isSignedIn ? identity?.userId : undefined;
  const target = useMemo(() => cloudLinkTarget(environment.entry), [environment.entry]);
  const link = usePrimaryCloudLinkState(target);
  const prepared = usePreparedConnection(environment.environmentId);
  const run = useAtomCommand(restore, { reportFailure: false, reportDefect: false });
  // Only account-discovered relay connections are considered as sources, never arbitrary paired hosts.
  const sources = environments
    .filter(
      (entry) =>
        entry.relayManaged &&
        entry.environmentId !== environment.environmentId &&
        entry.connection.phase === "connected",
    )
    .map((entry) => entry.environmentId)
    .sort()
    .join("\n");
  const issuer = link.data?.relayIssuer;
  const linkedUser = link.data?.cloudUserId;
  const targetReady = Option.isSome(prepared);
  useEffect(() => {
    if (!userId) return;
    let active = true;
    const set = (value: Parameters<typeof setAccountSettingsSyncStatus>[2]) => {
      if (active) setAccountSettingsSyncStatus(userId, environment.environmentId, value);
    };
    set({ status: "pending" });
    const timer = setTimeout(
      () =>
        set({
          status: "unavailable",
          message:
            "No configured account computer is available yet. You can continue setup or reconnect it to restore settings.",
        }),
      20_000,
    );
    if (issuer && linkedUser === userId && targetReady && sources) {
      clearTimeout(timer);
      set({ status: "restoring" });
      void (async () => {
        let restored = false;
        const total = { credentialRestored: false, skillsAdded: 0, skippedSkills: 0 };
        for (const sourceId of sources.split("\n") as EnvironmentId[]) {
          if (!active) return;
          const result = await run({
            identity: { cloudUserId: userId, relayIssuer: issuer },
            sourceId,
            targetId: environment.environmentId,
            isCurrent: () => active,
          });
          if (result._tag === "Success") {
            restored = true;
            total.credentialRestored ||= result.value.credentialRestored;
            total.skillsAdded += result.value.skillsAdded;
            total.skippedSkills += result.value.skippedSkills;
          }
        }
        set(
          restored
            ? { status: "restored", result: total }
            : {
                status: "unavailable",
                message:
                  "Account settings could not be restored. Update and reconnect a configured computer, or continue setup.",
              },
        );
      })();
    }
    return () => {
      active = false;
      clearTimeout(timer);
      clearAccountSettingsSyncStatus(userId, environment.environmentId);
    };
  }, [userId, issuer, linkedUser, targetReady, sources, run, environment.environmentId]);
  return null;
}
