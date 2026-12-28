import type RFB from "@novnc/novnc";
import {
  COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE,
  type DesktopClipboardContent,
  type EnvironmentId,
} from "@t3tools/contracts";
import { ClipboardPaste, Copy, Hand, MousePointerClick, RotateCw } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { DESKTOP_PASTE_AS_TEXT_EVENT } from "../../lib/desktopPasteAsText";
import { cn } from "../../lib/utils";
import {
  readRemoteComputerClipboard,
  refreshComputerLiveViewUrl,
  useComputerLiveViewUrl,
  writeRemoteComputerClipboard,
} from "../../state/computers";
import { useServerConfigs } from "../../state/entities";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  classifyClipboardShortcut,
  extractClipboardDataTransfer,
  readLocalClipboard,
  sendRemoteClipboardShortcut,
  writeLocalClipboard,
} from "./computerClipboard";
import { CONTROL_LEFT, isMacCommandKey } from "./computers.logic";
import { controlAddress, createComeBack } from "./liveViewComeBack";

// Past this a socket that neither opened nor failed reads as a hang, so it gets a way out.
const CONNECT_TIMEOUT_MS = 20_000;
// Deduplicate shortcut handling when both keydown and native Edit-menu copy/cut/paste fire.
const CLIPBOARD_DEDUP_MS = 150;
// Delay after sending Ctrl+C/X before reading the remote X11 clipboard (with one slower retry).
const COPY_PULL_INITIAL_DELAY_MS = 110;
const COPY_PULL_RETRY_DELAY_MS = 260;

type ViewStatus =
  | { readonly kind: "connecting" }
  | { readonly kind: "connected" }
  | { readonly kind: "reconnecting" }
  | { readonly kind: "closed"; readonly message: string };

const UNREACHABLE = "Could not reach the computer. It may have stopped; start it and reconnect.";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isScreenActive = (screen: HTMLDivElement | null): boolean => {
  if (screen === null) return false;
  const active = document.activeElement;
  return active !== null && screen.contains(active);
};

/**
 * An agent's computer screen, live. Watching is view-only. "Take Control" reconnects with
 * control: the server then forwards this viewer's mouse and keys and refuses the agent's actions
 * until control is handed back or this view closes. noVNC scales the screen to the space it has
 * and maps the pointer back to the computer's own pixels.
 *
 * A dropped connection comes back by itself for two minutes, asking for the control it had. The
 * server may say that is over; the view then only watches.
 */
export function ComputerLiveView(props: {
  readonly environmentId: EnvironmentId;
  readonly agentId: string;
  readonly agentName: string;
  /** Only the owner's sessions may take control; the server enforces it either way. */
  readonly canControl: boolean;
  /** Fills its parent instead of keeping the screen's shape, for the browser panel. */
  readonly fill?: boolean;
  /** The computer's name and state, and its own buttons, in one row with the controls here. */
  readonly heading?: ReactNode;
  readonly actions?: ReactNode;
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
  const rfbRef = useRef<RFB | null>(null);
  const lastRemoteHashRef = useRef<string | undefined>(undefined);
  const lastPushedTextRef = useRef<string | null>(null);
  const lastClipboardActionRef = useRef<{ readonly kind: string; readonly at: number }>({
    kind: "",
    at: 0,
  });
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onConnectionLostRef = useRef(props.onConnectionLost);
  onConnectionLostRef.current = props.onConnectionLost;
  const [status, setStatus] = useState<ViewStatus>({ kind: "connecting" });
  const [controlEnded, setControlEnded] = useState(false);
  const capabilities = useServerConfigs().get(props.environmentId)?.environment.capabilities;
  // An older server would hand control over without asking who has it now.
  const canReturnControlRef = useRef(false);
  if (capabilities) canReturnControlRef.current = capabilities.computerControlReturn === true;
  // Control this window already had is asked back, never taken anew. A view that opens in control
  // is one its caller closed while the computer could not be reached.
  const hadControlRef = useRef(control);

  const retryRef = useRef(() => {});
  retryRef.current = () => {
    setStatus({ kind: "reconnecting" });
    refreshComputerLiveViewUrl(key);
  };
  const [comeBack] = useState(() => createComeBack(() => retryRef.current()));
  useEffect(() => () => comeBack.stop(), [comeBack]);

  const endControl = () => {
    setControl(false);
    setControlEnded(true);
  };
  const lost = (message: string) => {
    const next = comeBack.lost();
    if (next === "retrying") {
      setStatus({ kind: "reconnecting" });
    } else {
      if (next === "gave-up" && control) endControl();
      setStatus({ kind: "closed", message });
    }
    onConnectionLostRef.current?.();
  };
  const connectionRef = useRef({ lost, endControl });
  connectionRef.current = { lost, endControl };
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);

  const showNotice = useCallback((message: string) => {
    setClipboardNotice(message);
    if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => {
      setClipboardNotice(null);
      noticeTimerRef.current = null;
    }, 2_000);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const markClipboardAction = useCallback((kind: string): boolean => {
    const now = Date.now();
    const prev = lastClipboardActionRef.current;
    if (prev.kind === kind && now - prev.at < CLIPBOARD_DEDUP_MS) {
      return false;
    }
    lastClipboardActionRef.current = { kind, at: now };
    return true;
  }, []);

  /**
   * Pulls the remote X11 clipboard (text or PNG image) onto the user's device clipboard.
   * When `knownHash` is passed, unchanged payloads return 304 and do nothing.
   */
  const pullRemoteToLocal = useCallback(
    async (options?: {
      readonly useKnownHash?: boolean;
      readonly notify?: boolean;
    }): Promise<boolean> => {
      const remote = await readRemoteComputerClipboard({
        environmentId: props.environmentId,
        agentId: props.agentId,
        ...(options?.useKnownHash && lastRemoteHashRef.current !== undefined
          ? { knownHash: lastRemoteHashRef.current }
          : {}),
      });
      if (remote === null || remote.kind === "empty") return false;
      lastRemoteHashRef.current = remote.hash;
      const wrote =
        remote.kind === "text"
          ? await writeLocalClipboard({ kind: "text", text: remote.text })
          : await writeLocalClipboard({ kind: "image", imagePngBase64: remote.imagePngBase64 });
      if (wrote && options?.notify) {
        showNotice(remote.kind === "image" ? "Copied image" : "Copied text");
      }
      return wrote;
    },
    [props.agentId, props.environmentId, showNotice],
  );

  /**
   * Pushes local clipboard content (text or PNG image) into the remote X11 clipboard and sends
   * Ctrl+V (or Ctrl+Shift+V for plain text) once the remote clipboard is updated.
   */
  const pushLocalAndPaste = useCallback(
    async (options?: {
      readonly content?: DesktopClipboardContent;
      readonly plainTextOnly?: boolean;
      readonly focusScreen?: boolean;
      readonly notify?: boolean;
    }): Promise<void> => {
      const rfb = rfbRef.current;
      if (rfb === null) return;
      const content = options?.content ?? (await readLocalClipboard());
      if (content.kind === "empty") return;
      if (options?.plainTextOnly && content.kind !== "text") return;

      const writePayload =
        content.kind === "text"
          ? ({ kind: "text", text: content.text } as const)
          : ({ kind: "image", imagePngBase64: content.imagePngBase64 } as const);

      const written = await writeRemoteComputerClipboard({
        environmentId: props.environmentId,
        agentId: props.agentId,
        content: writePayload,
      });

      if (written !== null) {
        lastRemoteHashRef.current = written.hash;
        if (content.kind === "text") {
          lastPushedTextRef.current = content.text;
        }
      } else if (content.kind === "text") {
        // Older container images without /clipboard still accept UTF-8 text over RFB.
        lastPushedTextRef.current = content.text;
        rfb.clipboardPasteFrom(content.text);
        await delay(60);
      } else {
        showNotice("Image paste requires an updated computer image.");
        return;
      }

      if (options?.focusScreen) {
        rfb.focus();
      }
      sendRemoteClipboardShortcut(rfb, options?.plainTextOnly ? "paste-plain" : "paste");
      if (options?.notify) {
        showNotice(content.kind === "image" ? "Pasted image" : "Pasted text");
      }
    },
    [props.agentId, props.environmentId, showNotice],
  );

  /**
   * Sends Ctrl+C or Ctrl+X to the remote desktop, then pulls the newly copied text or PNG image
   * back onto the local clipboard.
   */
  const triggerRemoteCopy = useCallback(
    async (action: "copy" | "cut"): Promise<void> => {
      const rfb = rfbRef.current;
      if (rfb === null) return;
      sendRemoteClipboardShortcut(rfb, action);
      await delay(COPY_PULL_INITIAL_DELAY_MS);
      const pulled = await pullRemoteToLocal({ useKnownHash: true });
      if (!pulled) {
        await delay(COPY_PULL_RETRY_DELAY_MS);
        await pullRemoteToLocal({ useKnownHash: true });
      }
    },
    [pullRemoteToLocal],
  );

  const clipboardActionsRef = useRef({
    markClipboardAction,
    pullRemoteToLocal,
    pushLocalAndPaste,
    triggerRemoteCopy,
  });
  useEffect(() => {
    clipboardActionsRef.current = {
      markClipboardAction,
      pullRemoteToLocal,
      pushLocalAndPaste,
      triggerRemoteCopy,
    };
  }, [markClipboardAction, pullRemoteToLocal, pushLocalAndPaste, triggerRemoteCopy]);

  useEffect(() => {
    if (!control) hadControlRef.current = false;
    const screen = screenRef.current;
    if (screen === null || typeof url !== "string") return;
    const back = control && hadControlRef.current;
    if (back && !canReturnControlRef.current) {
      connectionRef.current.endControl();
      return;
    }
    let rfb: RFB | null = null;
    let disposed = false;
    let removeListeners = () => {};
    setStatus((current) => (current.kind === "reconnecting" ? current : { kind: "connecting" }));
    // noVNC is loaded only when a live view opens, so it never weighs on the app's first load.
    void import("@novnc/novnc").then(
      ({ default: RFBClient }) => {
        if (disposed) return;
        const socket = new WebSocket(control ? controlAddress(url, back) : url);
        // Before noVNC listens, because its own event does not carry the code.
        let controlRefused = false;
        socket.addEventListener("close", (event) => {
          controlRefused = event.code === COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE;
        });
        rfb = new RFBClient(screen, socket, { shared: true });
        rfbRef.current = rfb;
        rfb.viewOnly = !control;
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.background = "transparent";
        rfb.addEventListener("connect", () => {
          comeBack.connected();
          setStatus({ kind: "connected" });
          if (!control) return;
          hadControlRef.current = true;
          rfb?.focus();
        });
        // Real-time text copies from the remote X server (including webpage "Copy" buttons).
        rfb.addEventListener("clipboard", (event) => {
          if (!control || disposed) return;
          const text = (event as CustomEvent<{ text?: string }>).detail?.text;
          if (typeof text !== "string" || text.length === 0) return;
          if (text === lastPushedTextRef.current) {
            lastPushedTextRef.current = null;
            return;
          }
          void writeLocalClipboard({ kind: "text", text });
        });

        // Capture-phase keyboard handler: intercepts copy/cut/paste before noVNC eats keydown,
        // and maps standalone Command presses on Mac to Control for Linux shortcuts (Cmd+A, Cmd+L...).
        const onKeyDownCapture = (event: globalThis.KeyboardEvent) => {
          if (!control || rfb === null) return;
          const shortcut = classifyClipboardShortcut(event, navigator.platform);
          if (shortcut === "copy" || shortcut === "cut") {
            event.preventDefault();
            event.stopPropagation();
            if (clipboardActionsRef.current.markClipboardAction(shortcut)) {
              void clipboardActionsRef.current.triggerRemoteCopy(shortcut);
            }
            return;
          }
          if (shortcut === "paste" || shortcut === "paste-plain") {
            // Stop noVNC's canvas handler from swallowing the key or sending a premature Ctrl+V.
            event.stopPropagation();
            const hasNativeBridge = typeof window.desktopBridge?.readClipboard === "function";
            if (hasNativeBridge) {
              event.preventDefault();
              if (clipboardActionsRef.current.markClipboardAction("paste")) {
                void clipboardActionsRef.current.pushLocalAndPaste({
                  plainTextOnly: shortcut === "paste-plain",
                });
              }
            }
            // In plain web browsers without desktopBridge, leave default action intact so the
            // browser fires a synchronous DOM `paste` event with `event.clipboardData` (no prompt).
            return;
          }
          if (isMacCommandKey(event, navigator.platform)) {
            event.preventDefault();
            event.stopPropagation();
            rfb.sendKey(CONTROL_LEFT.keysym, CONTROL_LEFT.code, true);
          }
        };

        const onKeyUpCapture = (event: globalThis.KeyboardEvent) => {
          if (!control || rfb === null || !isMacCommandKey(event, navigator.platform)) return;
          event.preventDefault();
          event.stopPropagation();
          rfb.sendKey(CONTROL_LEFT.keysym, CONTROL_LEFT.code, false);
        };

        // Native DOM copy/cut/paste events handle both macOS Electron Edit-menu accelerators
        // (Cmd+C/X/V) and web browser paste events carrying synchronous DataTransfer images/text.
        const onDocumentPaste = (event: ClipboardEvent) => {
          if (!control || !isScreenActive(screen)) return;
          event.preventDefault();
          if (!clipboardActionsRef.current.markClipboardAction("paste")) return;
          void (async () => {
            const fromEvent = await extractClipboardDataTransfer(event.clipboardData);
            await clipboardActionsRef.current.pushLocalAndPaste(
              fromEvent.kind === "empty" ? undefined : { content: fromEvent },
            );
          })();
        };

        const onDocumentCopy = (event: ClipboardEvent) => {
          if (!control || !isScreenActive(screen)) return;
          event.preventDefault();
          if (!clipboardActionsRef.current.markClipboardAction("copy")) return;
          void clipboardActionsRef.current.triggerRemoteCopy("copy");
        };

        const onDocumentCut = (event: ClipboardEvent) => {
          if (!control || !isScreenActive(screen)) return;
          event.preventDefault();
          if (!clipboardActionsRef.current.markClipboardAction("cut")) return;
          void clipboardActionsRef.current.triggerRemoteCopy("cut");
        };

        const onDesktopPasteAsText = (event: Event) => {
          if (!control || !isScreenActive(screen)) return;
          event.preventDefault();
          if (!clipboardActionsRef.current.markClipboardAction("paste")) return;
          void clipboardActionsRef.current.pushLocalAndPaste({ plainTextOnly: true });
        };

        // When leaving the live view inside the Electron desktop app, pull any image/text copied
        // via right-click context menus ("Copy image", "Copy link") onto the host clipboard.
        const onScreenFocusOut = (event: FocusEvent) => {
          if (!control) return;
          if (typeof window.desktopBridge?.writeClipboard !== "function") return;
          const next = event.relatedTarget as Node | null;
          if (next !== null && screen.contains(next)) return;
          void clipboardActionsRef.current.pullRemoteToLocal({ useKnownHash: true });
        };

        screen.addEventListener("keydown", onKeyDownCapture, true);
        screen.addEventListener("keyup", onKeyUpCapture, true);
        screen.addEventListener("focusout", onScreenFocusOut);
        document.addEventListener("paste", onDocumentPaste);
        document.addEventListener("copy", onDocumentCopy);
        document.addEventListener("cut", onDocumentCut);
        window.addEventListener(DESKTOP_PASTE_AS_TEXT_EVENT, onDesktopPasteAsText);
        removeListeners = () => {
          screen.removeEventListener("keydown", onKeyDownCapture, true);
          screen.removeEventListener("keyup", onKeyUpCapture, true);
          screen.removeEventListener("focusout", onScreenFocusOut);
          document.removeEventListener("paste", onDocumentPaste);
          document.removeEventListener("copy", onDocumentCopy);
          document.removeEventListener("cut", onDocumentCut);
          window.removeEventListener(DESKTOP_PASTE_AS_TEXT_EVENT, onDesktopPasteAsText);
        };
        rfb.addEventListener("disconnect", () => {
          rfb = null;
          rfbRef.current = null;
          if (disposed) return;
          if (controlRefused) connectionRef.current.endControl();
          else connectionRef.current.lost(UNREACHABLE);
        });
      },
      () => {
        if (!disposed) connectionRef.current.lost("The live view could not load. Try again.");
      },
    );
    return () => {
      disposed = true;
      removeListeners();
      rfbRef.current = null;
      rfb?.disconnect();
    };
  }, [url, control, comeBack]);

  const unauthorized = url instanceof Error ? url.message : null;
  useEffect(() => {
    if (unauthorized !== null) connectionRef.current.lost(unauthorized);
  }, [unauthorized]);

  // Each try has its own limit: `status` is a new object for every one of them.
  useEffect(() => {
    if (status.kind !== "connecting" && status.kind !== "reconnecting") return;
    const timer = setTimeout(() => connectionRef.current.lost(UNREACHABLE), CONNECT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [status, url]);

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

  const watchingNotice = controlEnded
    ? "You no longer have control. It ended while you were disconnected."
    : "Watching. Your mouse and keys do not reach this computer.";
  const notice = (
    <span className="min-w-0 text-xs text-muted-foreground" aria-live="polite">
      {clipboardNotice ??
        (control && status.kind !== "reconnecting"
          ? `You have control. ${props.agentName} waits until you hand it back. Shift+Esc leaves the screen.`
          : status.kind === "connected"
            ? watchingNotice
            : null)}
    </span>
  );
  return (
    <div className={cn("flex min-w-0 flex-col gap-2", props.fill && "min-h-0 flex-1")}>
      <div className="flex flex-wrap items-center gap-2">
        {props.heading && (
          <div className="mr-auto flex min-w-0 flex-wrap items-center gap-2">{props.heading}</div>
        )}
        {props.canControl && (
          <Button
            ref={controlButtonRef}
            size="sm"
            variant={control ? "default" : "outline"}
            onClick={() => {
              setControlEnded(false);
              setControl(!control);
            }}
            aria-pressed={control}
          >
            {control ? <Hand aria-hidden /> : <MousePointerClick aria-hidden />}
            {control ? "Hand Back to the Agent" : "Take Control"}
          </Button>
        )}
        {control && status.kind === "connected" && (
          <>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void pullRemoteToLocal({ notify: true })}
              title="Copy the computer's current clipboard (text or image) to this device"
            >
              <Copy aria-hidden />
              Copy From Computer
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void pushLocalAndPaste({ focusScreen: true, notify: true })}
              title="Paste this device's clipboard (text or image) into the computer"
            >
              <ClipboardPaste aria-hidden />
              Paste to Computer
            </Button>
          </>
        )}
        {status.kind === "closed" && (
          <Button size="sm" variant="outline" onClick={reconnect}>
            <RotateCw aria-hidden />
            Reconnect
          </Button>
        )}
        {!props.heading && notice}
        {props.actions}
      </div>
      {props.heading && notice}
      {status.kind === "closed" && (
        <Alert variant="warning">
          <AlertDescription>{status.message}</AlertDescription>
        </Alert>
      )}
      <div
        className={cn(
          "relative w-full overflow-hidden rounded-lg border bg-muted data-[control=true]:border-primary",
          props.fill
            ? "min-h-0 flex-1"
            : // The whole screen stays visible: it is as wide as its height in this window allows.
              "mx-auto aspect-[16/10] max-w-[max(20rem,calc((100dvh-21rem)*1.6))]",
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
        {(status.kind === "connecting" || status.kind === "reconnecting") && (
          <div
            role="status"
            className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-muted-foreground"
          >
            <Spinner />
            {status.kind === "reconnecting" ? "Reconnecting…" : "Connecting…"}
          </div>
        )}
      </div>
    </div>
  );
}
