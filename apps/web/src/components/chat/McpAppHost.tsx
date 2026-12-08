import type { McpAppResource } from "@t3tools/contracts";
import { AppWindowIcon, Maximize2Icon, Minimize2Icon, ShieldCheckIcon } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  buildMcpAppSrcDoc,
  clampMcpAppHeight,
  isSafeExternalAppUrl,
  MCP_APP_DEFAULT_HEIGHT_PX,
  MCP_APP_PROTOCOL_VERSION,
  parseMcpAppJsonRpcMessage,
} from "../../mcpApps";
import { Button } from "../ui/button";

export interface McpAppHostProps {
  readonly resource: McpAppResource;
  readonly toolName?: string | null;
  readonly toolInput?: unknown;
  readonly toolOutput?: unknown;
  readonly onSendMessageToChat?: (text: string) => void;
  readonly onOpenExternalUrl?: (url: string) => void;
}

/**
 * Sandboxed SEP-1865 (`ui://`) interactive MCP App host.
 *
 * Renders an MCP server's HTML UI inside an isolated `<iframe sandbox="allow-scripts allow-forms">`
 * with a strict Content-Security-Policy meta tag and handles the JSON-RPC 2.0 `postMessage`
 * bridge (`ui/initialize`, `ui/notifications/tool-input`, `ui/notifications/tool-result`,
 * `ui/size-change`, `ui/message`, and `ui/open-link`).
 */
export const McpAppHost = memo(function McpAppHost(props: McpAppHostProps) {
  const { resource, toolName, toolInput, toolOutput, onSendMessageToChat, onOpenExternalUrl } =
    props;
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [heightPx, setHeightPx] = useState<number>(MCP_APP_DEFAULT_HEIGHT_PX);
  const [expanded, setExpanded] = useState(false);
  const [lastBridgeNotice, setLastBridgeNotice] = useState<string | null>(null);

  const srcDoc = useMemo(() => buildMcpAppSrcDoc(resource), [resource]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const iframeWindow = iframeRef.current?.contentWindow;
      if (!iframeWindow || event.source !== iframeWindow) return;

      const msg = parseMcpAppJsonRpcMessage(event.data);
      if (!msg) return;

      const reply = (result: unknown) => {
        if (msg.id === undefined) return;
        iframeWindow.postMessage(
          {
            jsonrpc: "2.0",
            id: msg.id,
            result,
          },
          "*",
        );
      };

      const replyError = (code: number, message: string) => {
        if (msg.id === undefined) return;
        iframeWindow.postMessage(
          {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code, message },
          },
          "*",
        );
      };

      switch (msg.method) {
        case "ui/initialize": {
          reply({
            protocolVersion: MCP_APP_PROTOCOL_VERSION,
            hostInfo: { name: "CodeWrench", version: "1.0.0" },
            hostCapabilities: {
              openLinks: {},
              message: onSendMessageToChat ? {} : undefined,
            },
            hostContext: {
              toolInfo: {
                name: toolName ?? "mcp_app",
                uri: resource.uri,
              },
            },
          });
          // Push initial tool input and output immediately after handshake.
          iframeWindow.postMessage(
            {
              jsonrpc: "2.0",
              method: "ui/notifications/tool-input",
              params: { arguments: toolInput ?? {} },
            },
            "*",
          );
          if (toolOutput !== undefined) {
            iframeWindow.postMessage(
              {
                jsonrpc: "2.0",
                method: "ui/notifications/tool-result",
                params: { result: toolOutput },
              },
              "*",
            );
          }
          break;
        }
        case "ui/notifications/size-changed":
        case "ui/size-change": {
          const nextHeight = clampMcpAppHeight(msg.params?.height);
          setHeightPx(nextHeight);
          reply({ ok: true, height: nextHeight });
          break;
        }
        case "ui/message": {
          const text =
            typeof msg.params?.text === "string"
              ? msg.params.text
              : typeof msg.params?.content === "string"
                ? msg.params.content
                : "";
          if (text.trim().length > 0 && onSendMessageToChat) {
            onSendMessageToChat(text.trim());
            setLastBridgeNotice("Sent message from MCP App to chat.");
            reply({ ok: true });
          } else {
            replyError(-32602, "No message handler or empty text.");
          }
          break;
        }
        case "ui/open-link": {
          const url = msg.params?.url;
          if (!isSafeExternalAppUrl(url)) {
            replyError(-32602, "Blocked non-http(s) URL.");
            return;
          }
          if (onOpenExternalUrl) {
            onOpenExternalUrl(url);
          } else {
            window.open(url, "_blank", "noopener,noreferrer");
          }
          reply({ ok: true });
          break;
        }
        default: {
          replyError(-32601, `Unsupported MCP App method: ${msg.method}`);
          break;
        }
      }
    };

    if (typeof window === "undefined") return;
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [onOpenExternalUrl, onSendMessageToChat, resource.uri, toolInput, toolName, toolOutput]);

  const displayTitle = resource.title ?? toolName ?? resource.uri;
  const effectiveHeight = expanded ? Math.max(heightPx, 640) : heightPx;

  return (
    <div
      className="overflow-hidden rounded-lg border border-border/60 bg-background"
      data-testid="mcp-app-host"
      data-mcp-app-uri={resource.uri}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/50 bg-muted/30 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <AppWindowIcon className="size-3.5 shrink-0 text-primary" />
          <span className="truncate text-xs font-medium text-foreground">{displayTitle}</span>
          <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
            <ShieldCheckIcon className="size-2.5" />
            Sandboxed MCP App
          </span>
        </div>
        <Button
          size="xs"
          variant="ghost"
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-label={expanded ? "Collapse MCP App" : "Expand MCP App"}
        >
          {expanded ? <Minimize2Icon className="size-3" /> : <Maximize2Icon className="size-3" />}
          {expanded ? "Compact" : "Expand"}
        </Button>
      </div>

      {lastBridgeNotice ? (
        <div className="border-b border-border/40 bg-muted/20 px-2.5 py-1 text-3xs text-muted-foreground">
          {lastBridgeNotice}
        </div>
      ) : null}

      <iframe
        ref={iframeRef}
        title={displayTitle}
        sandbox="allow-scripts allow-forms"
        srcDoc={srcDoc}
        style={{ height: `${effectiveHeight}px` }}
        className="block w-full border-0 bg-transparent"
      />
    </div>
  );
});
