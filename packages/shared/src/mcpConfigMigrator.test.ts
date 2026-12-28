import { describe, expect, it } from "vite-plus/test";
import {
  mergeExternalMcpServers,
  parseExternalMcpConfig,
  redactMcpRecord,
} from "./mcpConfigMigrator.ts";

describe("mcpConfigMigrator", () => {
  it("parses Claude Desktop / Cursor mcpServers JSON including stdio and http servers", () => {
    const raw = JSON.stringify({
      mcpServers: {
        linear: {
          command: "npx",
          args: ["-y", "@linear/mcp-server"],
          env: { LINEAR_API_KEY: "lin_secret_123" },
        },
        supabase: {
          url: "https://mcp.supabase.com/mcp",
          headers: { Authorization: "Bearer tok_123" },
        },
        "t3-code": {
          url: "http://127.0.0.1:9999/mcp",
        },
      },
    });

    const result = parseExternalMcpConfig(raw);
    expect(result.detectedSource).toBe("cursor");
    expect(result.servers).toHaveLength(2);
    expect(result.warnings).toEqual([
      { serverKey: "t3-code", reason: 'Reserved built-in server id "t3-code"; skipped.' },
    ]);

    expect(result.servers[0]).toMatchObject({
      id: "linear",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@linear/mcp-server"],
      env: { LINEAR_API_KEY: "lin_secret_123" },
      enabled: true,
    });
    expect(result.servers[1]).toMatchObject({
      id: "supabase",
      transport: "http",
      url: "https://mcp.supabase.com/mcp",
      headers: { Authorization: "Bearer tok_123" },
    });
  });

  it("parses Antigravity serverUrl and VS Code JSONC fenced blocks", () => {
    const antigravity = parseExternalMcpConfig(
      '```json\n{"mcpServers":{"stripe":{"serverUrl":"https://mcp.stripe.com/sse","disabled":true}}}\n```',
    );
    expect(antigravity.detectedSource).toBe("antigravity");
    expect(antigravity.servers[0]).toMatchObject({
      id: "stripe",
      transport: "sse",
      url: "https://mcp.stripe.com/sse",
      enabled: false,
    });

    const vscode = parseExternalMcpConfig(
      '{"servers": {"postgres": {"command": "uvx", "args": ["mcp-server-postgres"],},}}',
    );
    expect(vscode.detectedSource).toBe("vscode");
    expect(vscode.servers[0]).toMatchObject({
      id: "postgres",
      transport: "stdio",
      command: "uvx",
    });
  });

  it("parses Claude Code per-project mcpServers and merges cleanly", () => {
    const claudeCode = parseExternalMcpConfig(
      JSON.stringify({
        hasCompletedOnboarding: true,
        projects: {
          "/home/dev/repo": {
            mcpServers: {
              github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
            },
          },
        },
      }),
    );

    expect(claudeCode.detectedSource).toBe("claude-code");
    expect(claudeCode.servers[0]?.note).toContain("/home/dev/repo");

    const merged = mergeExternalMcpServers(
      [
        {
          id: "existing",
          name: "existing",
          enabled: true,
          transport: "http",
          url: "https://example.com/mcp",
          source: "manual",
          providerScopes: ["all"],
        },
      ],
      claudeCode.servers,
    );
    expect(merged.added).toBe(1);
    expect(merged.merged.map((s) => s.id)).toEqual(["existing", "github"]);
  });

  it("keeps who may use an app when its config is pasted again", () => {
    const app = {
      id: "records",
      name: "Records",
      enabled: true,
      transport: "stdio",
      command: "records",
      source: "manual",
      providerScopes: ["all"],
    } as const;
    const { merged } = mergeExternalMcpServers(
      [{ ...app, providerScopes: ["director"] }],
      [{ ...app, command: "records-2" }],
    );
    expect(merged).toMatchObject([{ command: "records-2", providerScopes: ["director"] }]);
  });

  it("redacts secret-looking env keys while preserving non-secret values", () => {
    expect(
      redactMcpRecord({
        API_KEY: "secret",
        AUTH_TOKEN: "abc",
        ENVIRONMENT: "staging",
      }),
    ).toEqual({
      API_KEY: "••••••••",
      AUTH_TOKEN: "••••••••",
      ENVIRONMENT: "staging",
    });
  });
});
