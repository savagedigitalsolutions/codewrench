/** The part of noVNC's RFB client the live view uses. noVNC ships no types. */
declare module "@novnc/novnc" {
  export default class RFB extends EventTarget {
    constructor(
      target: HTMLElement,
      urlOrChannel: string | WebSocket,
      options?: { readonly shared?: boolean; readonly wsProtocols?: ReadonlyArray<string> },
    );
    viewOnly: boolean;
    scaleViewport: boolean;
    resizeSession: boolean;
    focusOnClick: boolean;
    background: string;
    disconnect(): void;
    focus(): void;
    /** Sends one key press or release as an X keysym with its DOM code. */
    sendKey(keysym: number, code: string | null, down?: boolean): void;
    /** Sends UTF-8 text to the remote X server clipboard over RFB. */
    clipboardPasteFrom(text: string): void;
  }
}
