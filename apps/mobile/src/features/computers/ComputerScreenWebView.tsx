import computerScreenScript from "@t3tools/mobile-computer-screen";
import { useImperativeHandle, useRef, useState, type Ref } from "react";
import { Platform } from "react-native";
import { WebView } from "react-native-webview";

import {
  computerScreenCall,
  computerScreenDocument,
  computerScreenMessage,
} from "./computer-screen-document";

const SOURCE = {
  html: computerScreenDocument(computerScreenScript),
  baseUrl: Platform.OS === "android" ? "https://localhost/" : "file:///",
};

export interface ComputerScreenRef {
  readonly connect: (input: { readonly url: string; readonly control: boolean }) => void;
  readonly disconnect: () => void;
  readonly zoom: () => void;
  readonly type: (input: { readonly erase: number; readonly text: string }) => void;
}

/** The computer's live picture, and the touches on it. */
export function ComputerScreenWebView(props: {
  readonly ref: Ref<ComputerScreenRef>;
  readonly onStatus: (status: "connected" | "disconnected", code?: number) => void;
  readonly onZoom: (zoomed: boolean) => void;
  /** A click landed on the computer, so the cursor may now be in another field. */
  readonly onClicked: () => void;
}) {
  const webView = useRef<WebView<object>>(null);
  const ready = useRef(false);
  /** A connection asked for before the page was ready to make it. */
  const waiting = useRef<string | null>(null);
  const [page, setPage] = useState(0);

  const run = (call: string) => webView.current?.injectJavaScript(call);
  useImperativeHandle(props.ref, () => ({
    connect: (input) => {
      const call = computerScreenCall("connect", input);
      if (ready.current) run(call);
      else waiting.current = call;
    },
    disconnect: () => {
      waiting.current = null;
      if (ready.current) run(computerScreenCall("disconnect"));
    },
    zoom: () => run(computerScreenCall("zoom")),
    type: (input) => run(computerScreenCall("type", input)),
  }));

  /** iOS and Android stop a page's process when memory is short. A new page takes its place. */
  const restart = () => {
    ready.current = false;
    waiting.current = null;
    setPage((page) => page + 1);
    props.onZoom(false);
    props.onStatus("disconnected");
  };

  return (
    <WebView<object>
      key={page}
      ref={webView}
      source={SOURCE}
      originWhitelist={["*"]}
      scrollEnabled={false}
      bounces={false}
      mixedContentMode="always"
      allowUniversalAccessFromFileURLs
      contentInsetAdjustmentBehavior="never"
      setSupportMultipleWindows={false}
      style={{ flex: 1, backgroundColor: "transparent" }}
      onContentProcessDidTerminate={restart}
      onRenderProcessGone={restart}
      onShouldStartLoadWithRequest={(request) =>
        request.url === "about:blank" || request.url === SOURCE.baseUrl
      }
      onMessage={(event) => {
        const message = computerScreenMessage(event.nativeEvent.data);
        if (message?.type === "ready") {
          ready.current = true;
          if (waiting.current) run(waiting.current);
          waiting.current = null;
        } else if (message?.type === "status") props.onStatus(message.status, message.code);
        else if (message?.type === "zoom") props.onZoom(message.zoomed);
        else if (message?.type === "clicked") props.onClicked();
      }}
    />
  );
}
