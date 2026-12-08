import type RFB from "@novnc/novnc";
import type { EnvironmentId } from "@t3tools/contracts";
import { Hand, MousePointerClick, RotateCw } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { refreshComputerLiveViewUrl, useComputerLiveViewUrl } from "../../state/computers";
import { CONTROL_LEFT, isMacCommandKey } from "./computers.logic";
import { cn } from "../../lib/utils";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

// Past this a socket that neither opened nor failed reads as a hang, so it gets a way out.
const CONNECT_TIMEOUT_MS = 20_000;

type ViewStatus =
  | { readonly kind: "connecting" }
  | { readonly kind: "connected" }
  | { readonly kind: "closed"; readonly message: string };

const UNREACHABLE = "Could not reach the computer. It may have stopped; start it and reconnect.";

/**
 * An agent's computer screen, live. Watching is view-only. "Take control" reconnects with
 * control: the server then forwards this viewer's mouse and keys and refuses the agent's actions
 * until control is handed back or this view closes. noVNC scales the screen to the space it has
 * and maps the pointer back to the computer's own pixels.
 */
export function ComputerLiveView(props: {
  readonly environmentId: EnvironmentId;
  readonly agentId: string;
  readonly agentName: string;
  /** Only the owner's sessions may take control; the server enforces it either way. */
  readonly canControl: boolean;
  /** Fills its parent instead of keeping the screen's shape, for the browser panel. */
  readonly fill?: boolean;
  /** Set both when the caller has to take control back; otherwise this view keeps it. */
  readonly control?: boolean;
  readonly onControlChange?: (control: boolean) => void;
  /** The connection ended without the owner asking, so what is known about the computer is old. */
  readonly onConnectionLost?: () => void;
}) {
  const [ownControl, setOwnControl] = useState(false);
  const control = props.control ?? ownControl;
  const setControl = props.onControlChange ?? setOwnControl;
  const key = { environmentId: props.environmentId, agentId: props.agentId, control };
  const url = useComputerLiveViewUrl(key);
  const screenRef = useRef<HTMLDivElement>(null);
  const controlButtonRef = useRef<HTMLButtonElement>(null);
  const onConnectionLostRef = useRef(props.onConnectionLost);
  onConnectionLostRef.current = props.onConnectionLost;
  const [status, setStatus] = useState<ViewStatus>({ kind: "connecting" });

  useEffect(() => {
    const screen = screenRef.current;
    if (screen === null || typeof url !== "string") return;
    let rfb: RFB | null = null;
    let disposed = false;
    let removeCommandListeners = () => {};
    setStatus({ kind: "connecting" });
    const close = (message: string) => {
      setStatus({ kind: "closed", message });
      onConnectionLostRef.current?.();
    };
    // noVNC is loaded only when a live view opens, so it never weighs on the app's first load.
    void import("@novnc/novnc").then(
      ({ default: RFBClient }) => {
        if (disposed) return;
        rfb = new RFBClient(screen, url, { shared: true });
        rfb.viewOnly = !control;
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.background = "transparent";
        rfb.addEventListener("connect", () => {
          setStatus({ kind: "connected" });
          if (control) rfb?.focus();
        });
        // On a Mac, Command is the shortcut key; the computer's Linux browser wants Control.
        // Captured on the screen before noVNC's canvas sees it, and sent as Control instead.
        const commandAsControl = (event: globalThis.KeyboardEvent) => {
          if (!control || rfb === null || !isMacCommandKey(event, navigator.platform)) return;
          event.preventDefault();
          event.stopPropagation();
          rfb.sendKey(CONTROL_LEFT.keysym, CONTROL_LEFT.code, event.type === "keydown");
        };
        screen.addEventListener("keydown", commandAsControl, true);
        screen.addEventListener("keyup", commandAsControl, true);
        removeCommandListeners = () => {
          screen.removeEventListener("keydown", commandAsControl, true);
          screen.removeEventListener("keyup", commandAsControl, true);
        };
        rfb.addEventListener("disconnect", (event) => {
          rfb = null;
          if (disposed) return;
          const clean = (event as CustomEvent<{ clean: boolean }>).detail?.clean === true;
          close(clean ? "The live view closed." : UNREACHABLE);
        });
      },
      () => {
        if (!disposed) close("The live view could not load. Try again.");
      },
    );
    return () => {
      disposed = true;
      removeCommandListeners();
      rfb?.disconnect();
    };
  }, [url, control]);

  useEffect(() => {
    if (status.kind !== "connecting") return;
    const timer = setTimeout(() => {
      setStatus({ kind: "closed", message: UNREACHABLE });
      onConnectionLostRef.current?.();
    }, CONNECT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [status.kind, url]);

  // Each connection spends its ticket, so reconnecting asks for a new one.
  const reconnect = () => {
    setStatus({ kind: "connecting" });
    refreshComputerLiveViewUrl(key);
  };

  // A focused screen sends every key to the computer, Tab included, so this is the way back out.
  const leaveScreen = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || !event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    controlButtonRef.current?.focus();
  };

  const failed = url instanceof Error;
  return (
    <div className={cn("flex min-w-0 flex-col gap-2", props.fill && "min-h-0 flex-1")}>
      <div className="flex flex-wrap items-center gap-2">
        {props.canControl && (
          <Button
            ref={controlButtonRef}
            size="sm"
            variant={control ? "default" : "outline"}
            onClick={() => setControl(!control)}
            aria-pressed={control}
          >
            {control ? <Hand aria-hidden /> : <MousePointerClick aria-hidden />}
            {control ? "Hand back to the agent" : "Take control"}
          </Button>
        )}
        {(status.kind === "closed" || failed) && (
          <Button size="sm" variant="outline" onClick={reconnect}>
            <RotateCw aria-hidden />
            Reconnect
          </Button>
        )}
        <span className="min-w-0 text-xs text-muted-foreground" aria-live="polite">
          {control
            ? `You have control. ${props.agentName} waits until you hand it back. Shift+Esc leaves the screen.`
            : status.kind === "connected"
              ? "Watching. Your mouse and keys do not reach this computer."
              : null}
        </span>
      </div>
      {failed && (
        <Alert variant="error">
          <AlertDescription>{url.message}</AlertDescription>
        </Alert>
      )}
      {status.kind === "closed" && (
        <Alert variant="warning">
          <AlertDescription>{status.message}</AlertDescription>
        </Alert>
      )}
      <div
        className={cn(
          "relative w-full overflow-hidden rounded-lg border bg-muted data-[control=true]:border-primary",
          props.fill ? "min-h-0 flex-1" : "aspect-[16/10]",
        )}
        data-control={control}
        onKeyDownCapture={leaveScreen}
      >
        <div
          ref={screenRef}
          className="absolute inset-0"
          role={control ? "application" : "img"}
          aria-label={`${props.agentName}'s computer screen`}
        />
        {status.kind === "connecting" && !failed && (
          <div className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Spinner />
            Connecting…
          </div>
        )}
      </div>
    </div>
  );
}
