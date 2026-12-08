import { describe, expect, it } from "vite-plus/test";
import {
  buildMcpAppCspHeader,
  buildMcpAppSrcDoc,
  clampMcpAppHeight,
  extractMcpAppResource,
  isSafeExternalAppUrl,
  parseMcpAppJsonRpcMessage,
} from "./mcpApps.ts";

describe("mcpApps (SEP-1865)", () => {
  it("extracts a ui:// resource from MCP content array and _meta.ui", () => {
    const fromContent = extractMcpAppResource({
      content: [
        { type: "text", text: "Chart rendered" },
        {
          type: "resource",
          resource: {
            uri: "ui://analytics/revenue-chart",
            mimeType: "text/html;profile=mcp-app",
            text: "<div>Revenue Chart</div>",
          },
        },
      ],
      _meta: {
        ui: {
          title: "Q4 Revenue",
          csp: { connectDomains: ["api.example.com"] },
        },
      },
    });

    expect(fromContent).toEqual({
      uri: "ui://analytics/revenue-chart",
      mimeType: "text/html;profile=mcp-app",
      html: "<div>Revenue Chart</div>",
      title: "Q4 Revenue",
      csp: { connectDomains: ["api.example.com"] },
    });

    const fromMeta = extractMcpAppResource({
      _meta: { ui: { resourceUri: "ui://linear/board", title: "Linear Board" } },
      structuredContent: { html: "<main>Board</main>" },
    });
    expect(fromMeta?.uri).toBe("ui://linear/board");
    expect(fromMeta?.html).toBe("<main>Board</main>");
  });

  it("ignores non-ui:// payloads", () => {
    expect(extractMcpAppResource({ content: [{ type: "text", text: "plain" }] })).toBeNull();
    expect(
      extractMcpAppResource({ uri: "https://evil.example/app", html: "<script>1</script>" }),
    ).toBeNull();
  });

  it("builds strict CSP header and injects it into srcDoc", () => {
    const header = buildMcpAppCspHeader({
      connectDomains: ["api.stripe.com", "bad; script-src *"],
      resourceDomains: ["https://cdn.example.com"],
    });
    expect(header).toContain("default-src 'none'");
    expect(header).toContain("connect-src https://api.stripe.com");
    expect(header).not.toContain("bad;");
    expect(header).toContain("https://cdn.example.com");

    const srcDoc = buildMcpAppSrcDoc({
      uri: "ui://demo/widget",
      mimeType: "text/html;profile=mcp-app",
      html: "<h1>Hello</h1>",
    });
    expect(srcDoc).toContain('http-equiv="Content-Security-Policy"');
    expect(srcDoc).toContain("<h1>Hello</h1>");
  });

  it("clamps iframe height, validates URLs, and parses JSON-RPC bridge messages", () => {
    expect(clampMcpAppHeight(40)).toBe(180);
    expect(clampMcpAppHeight(5000)).toBe(960);
    expect(clampMcpAppHeight(420)).toBe(420);

    expect(isSafeExternalAppUrl("https://example.com/docs")).toBe(true);
    expect(isSafeExternalAppUrl("javascript:alert(1)")).toBe(false);

    expect(
      parseMcpAppJsonRpcMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
        params: { appInfo: { name: "demo" } },
      }),
    ).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/initialize",
      params: { appInfo: { name: "demo" } },
    });
    expect(parseMcpAppJsonRpcMessage({ method: "missing-version" })).toBeNull();
  });
});
