/** The page the WebView shows. It holds no ticket: the app hands it each address as it dials. */
export function computerScreenDocument(script: string) {
  const safeScript = script.replace(/<\/script/gi, "<\\/script");
  const failure = `window.ReactNativeWebView.postMessage(JSON.stringify({type:"status",status:"disconnected"}));`;
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src ws: wss:"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"></head><body><script>window.addEventListener("error",function(){${failure}});window.addEventListener("unhandledrejection",function(){${failure}});\n${safeScript}\ntry{T3ComputerScreen.start();}catch{${failure}}</script></body></html>`;
}

/** A call into the page. The argument is data, including any JavaScript or HTML delimiters. */
export const computerScreenCall = (
  name: "connect" | "disconnect" | "zoom" | "type",
  input?: object,
) =>
  `window.T3ComputerScreen?.${name}(${input ? JSON.stringify(input).replace(/</g, "\\u003c") : ""}); true;`;

export type ComputerScreenMessage =
  | { readonly type: "ready" }
  | { readonly type: "clicked" }
  | { readonly type: "zoom"; readonly zoomed: boolean }
  | {
      readonly type: "status";
      readonly status: "connected" | "disconnected";
      /** Why the server closed the connection, when it said. */
      readonly code?: number;
    };

export function computerScreenMessage(data: string): ComputerScreenMessage | null {
  try {
    const message: unknown = JSON.parse(data);
    if (typeof message !== "object" || message === null || !("type" in message)) return null;
    if (message.type === "ready" || message.type === "clicked") return { type: message.type };
    if (message.type === "zoom" && "zoomed" in message && typeof message.zoomed === "boolean") {
      return { type: message.type, zoomed: message.zoomed };
    }
    if (
      message.type === "status" &&
      "status" in message &&
      (message.status === "connected" || message.status === "disconnected")
    ) {
      const { type, status } = message;
      return "code" in message && typeof message.code === "number"
        ? { type, status, code: message.code }
        : { type, status };
    }
  } catch {
    // Not a message from the page's script.
  }
  return null;
}

/**
 * What to press on the computer after the typing field changes: back over what no longer matches,
 * then the new characters. The iPhone's curly quotes and long dashes become the plain ones, and
 * emoji are left out: one can be several characters, so erasing it could take too much.
 */
export function typingChange(previous: string, next: string) {
  const before = [...plainPunctuation(previous)];
  const after = [...plainPunctuation(next)];
  let same = 0;
  while (same < before.length && same < after.length && before[same] === after[same]) same++;
  return { erase: before.length - same, text: after.slice(same).join("") };
}

const plainPunctuation = (text: string) =>
  text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\u2014/g, "--")
    .replace(/\u2026/g, "...")
    .replace(/[\u{10000}-\u{10ffff}]|\u200d|\ufe0f|\u20e3/gu, "");
