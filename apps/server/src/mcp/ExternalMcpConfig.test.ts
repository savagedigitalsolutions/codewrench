import { ExternalMcpServerConfig, ServerSettings } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  filterExternalMcpServersForProvider,
  toAcpExternalMcpServers,
  toClaudeExternalMcpServers,
  toCursorExternalMcpServers,
} from "./ExternalMcpConfig.ts";

const decodeSaved = Schema.decodeUnknownSync(Schema.Array(ExternalMcpServerConfig));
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

  it("keeps an app for the Director alone away from every other agent", () => {
    const base = {
      transport: "stdio",
      command: "records",
      enabled: true,
      source: "manual",
    } as const;
    const servers: ReadonlyArray<ExternalMcpServerConfig> = [
      { ...base, id: "private", name: "Private", providerScopes: ["director"] },
      { ...base, id: "shared", name: "Shared", providerScopes: ["all"] },
      { ...base, id: "coding", name: "Coding", providerScopes: ["claude", "codex"] },
    ];
    const ids = (scope: Parameters<typeof filterExternalMcpServersForProvider>[1]) =>
      filterExternalMcpServersForProvider(servers, scope).map(({ id }) => id);
    expect(ids("director")).toEqual(["private", "shared"]);
    expect([ids("claude"), ids("codex"), ids("cursor"), ids("acp")]).toEqual([
      ["shared", "coding"],
      ["shared", "coding"],
      ["shared"],
      ["shared"],
    ]);
    expect(Object.keys(toClaudeExternalMcpServers(servers))).not.toContain("private");
    expect(Object.keys(toCursorExternalMcpServers(servers))).not.toContain("private");
    expect(toAcpExternalMcpServers(servers, "acp").map(({ name }) => name)).not.toContain(
      "private",
    );
  });

  it("still reads a list saved before the Director had apps, and includes it", () => {
    const saved = decodeSaved([
      { id: "old", name: "Old", transport: "http", url: "https://records.example/mcp" },
      { id: "some", name: "Some", transport: "stdio", command: "x", providerScopes: ["codex"] },
      { id: "none", name: "None", transport: "stdio", command: "x", providerScopes: [] },
    ]);
    expect(filterExternalMcpServersForProvider(saved, "director").map(({ id }) => id)).toEqual([
      "old",
      "none",
    ]);
  });

  it("reads settings a newer version saved, and gives an app with an unknown scope to nobody", () => {
    const newer = {
      id: "newer",
      name: "Newer",
      transport: "http",
      url: "https://records.example/mcp",
      providerScopes: ["somebody-new"],
    };
    const { externalMcpServers: servers } = Schema.decodeUnknownSync(ServerSettings)({
      externalMcpServers: [newer],
    });
    // Kept word for word: dropped, it would read as "everyone".
    expect(servers[0]?.providerScopes).toEqual(["somebody-new"]);
    for (const scope of ["director", "claude", "codex", "cursor", "acp"] as const)
      expect(filterExternalMcpServersForProvider(servers, scope)).toEqual([]);
  });
});
