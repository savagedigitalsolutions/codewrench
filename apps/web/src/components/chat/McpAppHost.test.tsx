import TestRenderer, { act } from "react-test-renderer";
import { describe, expect, it } from "vite-plus/test";
import { McpAppHost } from "./McpAppHost";

describe("McpAppHost", () => {
  it("renders a sandboxed iframe with strict CSP srcDoc and expand toggle", () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <McpAppHost
          toolName="render_chart"
          resource={{
            uri: "ui://charts/revenue",
            mimeType: "text/html;profile=mcp-app",
            title: "Revenue Chart",
            html: "<div id='chart'>Q4</div>",
            csp: { connectDomains: ["api.example.com"] },
          }}
        />,
      );
    });

    const iframe = renderer.root.findByType("iframe");
    expect(iframe.props.sandbox).toBe("allow-scripts allow-forms");
    expect(iframe.props.title).toBe("Revenue Chart");
    expect(String(iframe.props.srcDoc)).toContain("Content-Security-Policy");
    expect(String(iframe.props.srcDoc)).toContain("https://api.example.com");
    expect(iframe.props.style).toEqual({ height: "360px" });

    const expandButton = renderer.root.findByProps({ "aria-label": "Expand MCP App" });
    act(() => {
      expandButton.props.onClick();
    });

    const expandedIframe = renderer.root.findByType("iframe");
    expect(expandedIframe.props.style).toEqual({ height: "640px" });

    act(() => {
      renderer.unmount();
    });
  });
});
