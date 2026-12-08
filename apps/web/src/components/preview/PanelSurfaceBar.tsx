import type { ScopedThreadRef } from "@t3tools/contracts";
import { Laptop, Monitor, Play } from "lucide-react";

import { BringSignInsButton } from "../computers/BringSignIns";
import { Button } from "../ui/button";
import { ToggleGroup, Toggle } from "../ui/toggle-group";
import {
  agentUsesDeviceBrowser,
  sharedBrowserPanelLabel,
  type PanelSurface,
} from "./threadPanelSurface.logic";
import { useThreadPanelSurfaceStore } from "./threadPanelSurfaceStore";
import type { ThreadComputer } from "./useThreadComputer";

/**
 * Says which browser the panel is showing whenever the agent's may be another one: the switch
 * between the two, on the shared browser that its sign-ins serve every thread, and on the
 * device's browser the fact that the agent cannot use it.
 */
export function PanelSurfaceBar({
  threadRef,
  computer,
  surface,
  deviceBrowserAvailable,
}: {
  threadRef: ScopedThreadRef;
  computer: ThreadComputer;
  surface: PanelSurface;
  deviceBrowserAvailable: boolean;
}) {
  const canSwitch = deviceBrowserAvailable && computer.hasComputer;
  const warnOnDevice =
    surface === "device" &&
    deviceBrowserAvailable &&
    (computer.hasComputer || computer.switchedOn) &&
    !agentUsesDeviceBrowser(computer.signInCards);
  const sharedLabel = sharedBrowserPanelLabel({ surface, agentId: computer.agentId });
  if (!canSwitch && !warnOnDevice && sharedLabel === null) return null;
  const signInIds = computer.signInCards.map((card) => card.id);
  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-b px-3 py-1.5">
      {canSwitch && (
        <ToggleGroup
          aria-label="Which browser this panel shows"
          value={[surface]}
          onValueChange={([next]) => {
            if (next === "computer" || next === "device") {
              useThreadPanelSurfaceStore.getState().choose(threadRef, next, signInIds);
            }
          }}
        >
          <Toggle value="computer">
            <Monitor aria-hidden />
            {computer.shared ? "Shared browser" : "Agent's computer"}
          </Toggle>
          <Toggle value="device">
            <Laptop aria-hidden />
            This device
          </Toggle>
        </ToggleGroup>
      )}
      {sharedLabel !== null && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">{sharedLabel}</p>
          <BringSignInsButton environmentId={threadRef.environmentId} size="xs" />
        </div>
      )}
      {warnOnDevice && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1">
            This browser is on your device. The agent's browser is on a computer on the server, so
            it cannot use sign-ins made here.
          </span>
          {!computer.hasComputer && computer.agentId !== null && (
            <Button size="xs" variant="outline" onClick={() => void computer.start()}>
              <Play aria-hidden />
              Start computer
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
