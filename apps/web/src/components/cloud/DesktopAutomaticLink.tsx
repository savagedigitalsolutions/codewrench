import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useAccountSession } from "~/cloud/accountSessionContext";
import {
  hasDesktopLinkDecision,
  rememberDesktopLinkDecision,
  shouldAutoLinkDesktop,
} from "~/cloud/desktopAutoLink";
import { cloudLinkTarget } from "~/cloud/primaryCloudLinkState";
import { useCloudLinkController } from "~/cloud/useCloudLinkController";
import type { EnvironmentPresentation } from "~/state/environments";
import { useEnvironments } from "~/state/environments";
import { Button } from "../ui/button";

export function DesktopAutomaticLink() {
  const { environments } = useEnvironments();
  if (!window.desktopBridge) return null;
  return (
    <>
      {environments
        .filter(
          (environment) =>
            environment.entry.enabled &&
            environment.connection.phase === "connected" &&
            cloudLinkTarget(environment.entry) !== null,
        )
        .map((environment) => (
          <LocalEnvironmentLink key={environment.environmentId} environment={environment} />
        ))}
    </>
  );
}

function LocalEnvironmentLink({ environment }: { readonly environment: EnvironmentPresentation }) {
  const target = useMemo(() => cloudLinkTarget(environment.entry), [environment.entry]);
  const controller = useCloudLinkController(target);
  const { identity, isLoaded, isSignedIn } = useAccountSession();
  const userId = isLoaded && isSignedIn ? (identity?.userId ?? null) : null;
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const attempted = useRef<string | null>(null);
  const reconcile = useEffectEvent((publish: boolean) =>
    controller.reconcileCloudState({ managedTunnel: true, publish }, true),
  );
  const state = controller.linkState.data;
  const stateError = controller.linkState.error;
  const pending = controller.linkState.isPending;

  useEffect(() => {
    if (!userId) {
      attempted.current = null;
      setError(null);
      return;
    }
    if (pending || state === null) return;
    const key = JSON.stringify([userId, environment.environmentId, attempt]);
    if (attempted.current === key) return;
    attempted.current = key;
    setError(null);
    let active = true;
    try {
      if (state.linked && state.cloudUserId === userId) {
        rememberDesktopLinkDecision(userId, environment.environmentId);
      } else if (
        shouldAutoLinkDesktop({
          userId,
          state,
          hasDecision: hasDesktopLinkDecision(userId, environment.environmentId),
        })
      ) {
        void reconcile(state.publishAgentActivity)
          .then((ok) => {
            if (active && !ok) setError("Could not connect this computer to your account.");
          })
          .catch((cause: unknown) => {
            if (active)
              setError(
                cause instanceof Error
                  ? cause.message
                  : "Could not connect this computer to your account.",
              );
          });
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save account connection preferences.",
      );
    }
    return () => {
      active = false;
    };
  }, [userId, environment.environmentId, state, pending, attempt]);

  if (!userId || !(error || stateError || controller.operationError)) return null;
  return (
    <div role="alert" className="flex items-center gap-2 px-4 py-2 text-sm">
      <span>
        {environment.label}: {controller.operationError || error || stateError}
      </span>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          controller.linkState.refresh();
          setAttempt((value) => value + 1);
        }}
      >
        Retry connection
      </Button>
    </div>
  );
}
