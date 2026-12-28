import type { EnvironmentId, HostComputerOs } from "@t3tools/contracts";
import { useEffect } from "react";

import { useDirector2Settings } from "../workbench/agents/useDirector2";

/** The owner is answering something in the page. */
const questionInPage = () =>
  document.querySelector('[role="dialog"], [role="alertdialog"]') !== null;

/**
 * Lets the desktop app bring up Trust This Computer by itself once computer control is on for this
 * computer. The app decides whether to ask, and stops for good once the owner answered.
 */
export function useOfferComputerTrust(environmentId: EnvironmentId, os: HostComputerOs | null) {
  const { value } = useDirector2Settings(environmentId);
  const enabled =
    os === "mac" ? value.hostControlMac : os === "windows" ? value.hostControlWindows : false;
  useEffect(() => {
    const bridge = window.desktopBridge?.hostControl;
    const offer = bridge?.offerComputerTrust;
    if (!enabled || !offer) return;
    const offerWhenFree = () => {
      if (document.hasFocus() && !questionInPage()) {
        void offer({ environmentId }).catch(() => undefined);
      }
    };
    offerWhenFree();
    window.addEventListener("focus", offerWhenFree);
    const stopListening = bridge.onComputerTrustChanged?.(offerWhenFree);
    return () => {
      stopListening?.();
      window.removeEventListener("focus", offerWhenFree);
    };
  }, [enabled, environmentId]);
}
