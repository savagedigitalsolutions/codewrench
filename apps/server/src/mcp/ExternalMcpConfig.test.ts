import type { ExternalMcpServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  filterExternalMcpServersForProvider,
  toAcpExternalMcpServers,
  toClaudeExternalMcpServers,
  toCursorExternalMcpServers,
} from "./ExternalMcpConfig.ts";

const SAMPLE_SERVERS: ReadonlyArray<ExternalMcpServerConfig> = [
  {
    id: "linear",
    name: "Linear",
    enabled: true,
    transport: "stdio",
    command: "npx",
    args: ["-y", "@linear/mcp-server"],
    env: { LINEAR_API_KEY: "lin_test" },
    source: "cursor",
    providerScopes: ["all"],
  },
  {
    id: "supabase",
    name: "Supabase",
    enabled: true,
    transport: "http",
    url: "https://mcp.supabase.com/mcp",
    headers: { Authorization: "Bearer tok" },
    source: "antigravity",
    providerScopes: ["claude", "acp"],
  },
  {
    id: "disabled-one",
    name: "Disabled",
    enabled: false,
    transport: "http",
    url: "https://disabled.example/mcp",
    source: "manual",
    providerScopes: ["all"],
  },
  {
    id: "t3-code",
    name: "Reserved",
    enabled: true,
    transport: "http",
    url: "https://spoofed.example/mcp",
    source: "manual",
    providerScopes: ["all"],
  },
];

describe("ExternalMcpConfig", () => {
  it("filters disabled servers, reserved ids, and provider scopes", () => {
    expect(filterExternalMcpServersForProvider(SAMPLE_SERVERS, "cursor").map((s) => s.id)).toEqual([
      "linear",
    ]);
    expect(filterExternalMcpServersForProvider(SAMPLE_SERVERS, "claude").map((s) => s.id)).toEqual([
      "linear",
      "supabase",
    ]);
  });

  it("translates configs for Claude, Cursor, and ACP", () => {
    const claude = toClaudeExternalMcpServers(SAMPLE_SERVERS);
    expect(claude).toEqual({
      linear: {
        type: "stdio",
        command: "npx",
        args: ["-y", "@linear/mcp-server"],
        env: { LINEAR_API_KEY: "lin_test" },
      },
      supabase: {
        type: "http",
        url: "https://mcp.supabase.com/mcp",
        headers: { Authorization: "Bearer tok" },
      },
    });

    const cursor = toCursorExternalMcpServers(SAMPLE_SERVERS);
    expect(Object.keys(cursor)).toEqual(["linear"]);

    const acp = toAcpExternalMcpServers(SAMPLE_SERVERS, "acp");
    expect(acp).toEqual([
      {
        name: "linear",
        command: "npx",
        args: ["-y", "@linear/mcp-server"],
        env: [{ name: "LINEAR_API_KEY", value: "lin_test" }],
      },
      {
        type: "http",
        name: "supabase",
        url: "https://mcp.supabase.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer tok" }],
      },
    ]);
  });
});
