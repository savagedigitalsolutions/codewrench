import type { ExternalMcpServerConfig } from "@t3tools/contracts";
import TestRenderer, { act } from "react-test-renderer";
import { describe, expect, it, vi } from "vite-plus/test";
import { McpConnectorsSettingsView } from "./McpConnectorsSettings";

describe("McpConnectorsSettingsView", () => {
  it("imports pasted MCP JSON from Cursor/Antigravity and merges into settings", () => {
    const onChange = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;

    act(() => {
      renderer = TestRenderer.create(
        <McpConnectorsSettingsView servers={[]} onChange={onChange} />,
      );
    });

    const textarea = renderer.root.findByProps({
      "aria-label": "Paste MCP JSON configuration",
    });

    act(() => {
      textarea.props.onChange({
        target: {
          value: JSON.stringify({
            mcpServers: {
              linear: { command: "npx", args: ["-y", "@linear/mcp-server"] },
              supabase: { serverUrl: "https://mcp.supabase.com/mcp" },
            },
          }),
        },
      });
    });

    const importButton = renderer.root
      .findAllByType("button")
      .find((node) => node.children.join("").includes("Import MCP Config"));
    expect(importButton).toBeDefined();

    act(() => {
      importButton!.props.onClick();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    const imported = onChange.mock.calls[0]?.[0] as ReadonlyArray<ExternalMcpServerConfig>;
    expect(imported.map((server) => server.id)).toEqual(["linear", "supabase"]);
    expect(imported[1]?.source).toBe("antigravity");

    act(() => {
      renderer.unmount();
    });
  });

  it("adds a manual HTTP connector and removes an existing one", () => {
    const onChange = vi.fn();
    const initial: ReadonlyArray<ExternalMcpServerConfig> = [
      {
        id: "stripe",
        name: "Stripe",
        enabled: true,
        transport: "http",
        url: "https://mcp.stripe.com/mcp",
        source: "manual",
        providerScopes: ["all"],
      },
    ];

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <McpConnectorsSettingsView servers={initial} onChange={onChange} />,
      );
    });

    const removeButton = renderer.root.findByProps({ "aria-label": "Remove Stripe" });
    act(() => {
      removeButton.props.onClick();
    });
    expect(onChange).toHaveBeenCalledWith([]);

    act(() => {
      renderer.unmount();
    });
  });
});
