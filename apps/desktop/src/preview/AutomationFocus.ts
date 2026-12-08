// @effect-diagnostics globalConsole:off -- Opt-in bounded diagnostics from native focus callbacks.
import { app, BrowserWindow } from "electron";

// isFocused/getFocusedWebContents report embedded guests as focused even while
// keys route to the host on macOS. Chromium's focused frame is the ownership
// signal; WebContents.focus() alone cannot undo a CDP click's frame transfer.
export async function preserveAutomationFocus(guest: Electron.WebContents, actionId: string) {
  const host = guest.hostWebContents;
  const window = host && BrowserWindow.fromWebContents(host);
  const key = JSON.stringify(`__codewrenchFocus_${actionId}`);
  let cancelled = false;
  let disposed = false;
  let restoring = false;
  const eligible = Boolean(
    host &&
    window &&
    !host.isDestroyed() &&
    !window.isDestroyed() &&
    window.isFocused() &&
    window.isEnabled() &&
    host.focusedFrame === host.mainFrame,
  );
  const diagnostic = (phase: string) => {
    if (
      process.env.CODEWRENCH_DEBUG_PREVIEW_FOCUS !== "1" ||
      app.isPackaged ||
      diagnosticCount >= 100
    )
      return;
    diagnosticCount++;
    console.debug("preview-native-focus", {
      actionId,
      phase,
      hostId: host?.id ?? null,
      guestId: guest.id,
      focusedFrameId: host?.focusedFrame?.routingId ?? null,
      windowId: window?.id ?? null,
      cancelled,
    });
  };
  const cancel = () => {
    cancelled = true;
  };
  const mouse = (_event: unknown, input: Electron.InputEvent) => {
    if (input.type === "mouseDown") cancel();
  };
  const keyInput = (_event: unknown, input: Electron.Input) => {
    if (
      input.type === "keyDown" &&
      (input.meta || input.control || input.key === "Tab" || input.key === "Escape")
    )
      cancel();
  };
  const repair = async () => {
    if (!eligible || cancelled || disposed || restoring || !host || !window) return;
    if (
      host.isDestroyed() ||
      guest.isDestroyed() ||
      window.isDestroyed() ||
      !window.isFocused() ||
      !window.isEnabled() ||
      guest.hostWebContents !== host
    ) {
      cancel();
      return;
    }
    const focused = host.focusedFrame;
    if (focused === host.mainFrame) return;
    if (!focused || focused !== guest.focusedFrame) {
      cancel();
      return;
    }
    restoring = true;
    try {
      diagnostic("restore");
      const restored = await host.executeJavaScript(`globalThis[${key}]?.restore()`);
      if (!restored) cancel();
    } finally {
      restoring = false;
    }
  };
  const detach = () => {
    if (!eligible || !host || !window) return;
    window.off("blur", cancel);
    window.off("close", cancel);
    host.off("input-event", mouse);
    host.off("before-input-event", keyInput);
    host.off("did-start-navigation", cancel);
    guest.off("did-create-window", cancel);
  };
  if (eligible && host && window) {
    window.on("blur", cancel);
    window.on("close", cancel);
    host.on("input-event", mouse);
    host.on("before-input-event", keyInput);
    host.on("did-start-navigation", cancel);
    guest.on("did-create-window", cancel);
    try {
      await host.executeJavaScript(`(() => {
        const element = document.activeElement;
        let cancelled = false;
        const cancel = () => { cancelled = true; };
        document.addEventListener("pointerdown", cancel, true);
        globalThis[${key}] = {
          restore() {
            const active = document.activeElement;
            if (cancelled || !element?.isConnected || element === document.body ||
                (active !== element && !(active?.tagName === "WEBVIEW" && active.getWebContentsId() === ${guest.id}))) return false;
            element.focus({ preventScroll: true });
            return document.activeElement === element;
          },
          dispose() { document.removeEventListener("pointerdown", cancel, true); }
        };
      })()`);
      diagnostic("begin");
    } catch (error) {
      detach();
      throw error;
    }
  }
  return {
    cancel,
    get cancelled() {
      return cancelled;
    },
    repair,
    async dispose() {
      if (disposed) return;
      try {
        await repair();
      } finally {
        disposed = true;
        detach();
        if (eligible && host && !host.isDestroyed()) {
          await host.executeJavaScript(`globalThis[${key}]?.dispose(); delete globalThis[${key}]`);
        }
        diagnostic("end");
      }
    },
  };
}
let diagnosticCount = 0;
