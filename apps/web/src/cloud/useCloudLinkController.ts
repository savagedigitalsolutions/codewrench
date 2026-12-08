import { findErrorTraceId } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useLayoutEffect, useRef, useState } from "react";

import type { CloudLinkTarget } from "./linkEnvironment";
import { hasDesktopLinkDecision, rememberDesktopLinkDecision } from "./desktopAutoLink";
import { toastManager } from "../components/ui/toast";
import { relayEnvironmentDiscovery } from "../state/relay";
import { useAtomCommand } from "../state/use-atom-command";
import {
  readCloudLinkState,
  linkPrimaryEnvironment as linkPrimaryEnvironmentAtom,
  unlinkPrimaryEnvironment as unlinkPrimaryEnvironmentAtom,
  updatePrimaryEnvironmentPreferences as updatePrimaryEnvironmentPreferencesAtom,
} from "./linkEnvironmentAtoms";
import { usePrimaryCloudLinkState } from "./primaryCloudLinkState";
import { useAccountSession } from "./accountSessionContext";

export interface CloudLinkDesiredState {
  readonly managedTunnel: boolean;
  readonly publish: boolean;
}

/**
 * Drives the primary environment's CodeWrench Connect link. CodeWrench Connect (managed
 * tunnel) and agent-activity publishing are independent capabilities backed by
 * a single relay link, so consumers express the full desired state and
 * `reconcileCloudState` applies it: unlink when neither is wanted, otherwise
 * (re)link with the mode the managed-tunnel bit implies and set the publish
 * preference. Re-linking only happens when the managed-tunnel mode actually
 * changes, so flipping publish alone is cheap.
 */
export function useCloudLinkController(targetOverride?: CloudLinkTarget | null) {
  const { getToken, isSignedIn, identity } = useAccountSession();
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  const linkPrimaryEnvironment = useAtomCommand(linkPrimaryEnvironmentAtom, {
    reportFailure: false,
  });
  const unlinkPrimaryEnvironment = useAtomCommand(unlinkPrimaryEnvironmentAtom, {
    reportFailure: false,
  });
  const updatePrimaryEnvironmentPreferences = useAtomCommand(
    updatePrimaryEnvironmentPreferencesAtom,
    { reportFailure: false },
  );
  const readState = useAtomCommand(readCloudLinkState, { reportFailure: false });
  const primaryCloudLinkState = usePrimaryCloudLinkState(targetOverride);
  const [operationError, setOperationError] = useState<string | null>(null);
  const currentAccount = useRef<string | null>(null);
  const accountGeneration = useRef(0);
  const observedAccount = useRef<string | null>(null);
  useLayoutEffect(() => {
    const nextAccount = isSignedIn ? (identity?.userId ?? null) : null;
    if (observedAccount.current !== nextAccount) {
      accountGeneration.current += 1;
      observedAccount.current = nextAccount;
    }
    setOperationError(null);
    currentAccount.current = isSignedIn ? (identity?.userId ?? null) : null;
    return () => {
      currentAccount.current = null;
    };
  }, [isSignedIn, identity?.userId]);

  const reportUpdateFailure = (cause: unknown) => {
    const message =
      cause instanceof Error ? cause.message : "Could not update CodeWrench Connect access.";
    const traceId = findErrorTraceId(cause);
    console.error("[t3-connect] Could not update CodeWrench Connect", { message, traceId, cause });
    setOperationError(traceId ? `${message} Trace ID: ${traceId}` : message);
    toastManager.add({
      type: "error",
      title: "Could not update CodeWrench Connect",
      description: message,
      data: traceId
        ? {
            secondaryActionProps: {
              children: "Copy trace ID",
              onClick: () => void navigator.clipboard?.writeText(traceId),
            },
          }
        : undefined,
    });
  };

  // Older environment servers predate the managedTunnelActive field; for them a
  // link always implies a managed tunnel, so fall back to `linked`.
  const managedTunnelActive =
    primaryCloudLinkState.data?.managedTunnelActive ?? primaryCloudLinkState.data?.linked ?? false;
  const publishAgentActivity = primaryCloudLinkState.data?.publishAgentActivity ?? false;
  const linked = primaryCloudLinkState.data?.linked ?? false;

  const reconcileCloudState = async (
    desired: CloudLinkDesiredState,
    automatic = false,
  ): Promise<boolean> => {
    setOperationError(null);
    const target = primaryCloudLinkState.target;
    if (!target) {
      reportUpdateFailure(new Error("Local environment is not ready yet."));
      return false;
    }
    const wantsLink = desired.managedTunnel || desired.publish;
    const account = currentAccount.current;
    const generation = accountGeneration.current;
    const isCurrent = () =>
      account !== null &&
      currentAccount.current === account &&
      accountGeneration.current === generation &&
      (!automatic || !hasDesktopLinkDecision(account, target.environmentId));
    const stateResult = await readState({ target });
    if (stateResult._tag === "Failure") {
      reportUpdateFailure(squashAtomCommandFailure(stateResult));
      return false;
    }
    if (currentAccount.current !== account || accountGeneration.current !== generation)
      return false;
    const state = stateResult.value;
    if (wantsLink && state?.cloudUserId && state.cloudUserId !== account) {
      reportUpdateFailure(
        new Error(
          "This environment is linked to another account. Unlink it from that account first.",
        ),
      );
      return false;
    }
    if (
      automatic &&
      (state?.linked || !state || !account || hasDesktopLinkDecision(account, target.environmentId))
    )
      return true;
    const tokenResult = await settlePromise(() => getToken());

    // A failure after this point may follow a partially applied mutation (e.g.
    // the link succeeded but the preference update did not), so every exit —
    // success or failure — refreshes the rendered state to whatever the server
    // actually holds now.
    if (currentAccount.current !== account || accountGeneration.current !== generation)
      return false;
    if (!wantsLink) {
      const unlinkedAccount = state?.cloudUserId ?? account;
      if (window.desktopBridge && unlinkedAccount) {
        try {
          rememberDesktopLinkDecision(unlinkedAccount, target.environmentId);
        } catch (cause) {
          reportUpdateFailure(cause);
          return false;
        }
      }
      // Unlink works without a relay token — a failed token read must not
      // leave the user unable to turn CodeWrench Connect off.
      const unlinkResult = await unlinkPrimaryEnvironment({
        target,
        clerkToken: tokenResult._tag === "Success" ? (tokenResult.value ?? null) : null,
      });
      if (unlinkResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(unlinkResult)) {
          reportUpdateFailure(squashAtomCommandFailure(unlinkResult));
        }
        primaryCloudLinkState.refresh();
        return false;
      }
    } else {
      if (tokenResult._tag === "Failure") {
        reportUpdateFailure(squashAtomCommandFailure(tokenResult));
        return false;
      }
      const clerkToken = tokenResult.value;
      if (!clerkToken) {
        reportUpdateFailure(new Error("Sign in to CodeWrench Connect before enabling this."));
        return false;
      }
      if (!state?.linked || (state.managedTunnelActive ?? state.linked) !== desired.managedTunnel) {
        const linkResult = await linkPrimaryEnvironment({
          target,
          clerkToken,
          mode: desired.managedTunnel ? "managed" : "publish_only",
          ...(account ? { expectedCloudUserId: account } : {}),
          isCurrent,
        });
        if (currentAccount.current !== account || accountGeneration.current !== generation)
          return false;
        if (linkResult._tag === "Failure") {
          if (!isAtomCommandInterrupted(linkResult)) {
            reportUpdateFailure(squashAtomCommandFailure(linkResult));
          }
          primaryCloudLinkState.refresh();
          return false;
        }
      }
      if (!isCurrent()) return false;
      const prefResult = await updatePrimaryEnvironmentPreferences({
        target,
        publishAgentActivity: desired.publish,
      });
      if (prefResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(prefResult)) {
          reportUpdateFailure(squashAtomCommandFailure(prefResult));
        }
        primaryCloudLinkState.refresh();
        return false;
      }
    }

    if (wantsLink && window.desktopBridge && account) {
      try {
        rememberDesktopLinkDecision(account, target.environmentId);
      } catch (cause) {
        reportUpdateFailure(cause);
        return false;
      }
    }
    primaryCloudLinkState.refresh();
    const refreshResult = await refreshRelayEnvironments();
    if (refreshResult._tag === "Failure" && !isAtomCommandInterrupted(refreshResult)) {
      reportUpdateFailure(squashAtomCommandFailure(refreshResult));
      return false;
    }
    return true;
  };

  return {
    isSignedIn,
    linkState: primaryCloudLinkState,
    linked,
    managedTunnelActive,
    publishAgentActivity,
    operationError,
    reconcileCloudState,
  };
}
