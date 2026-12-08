import {
  RESERVED_EXTERNAL_MCP_IDS,
  type ExternalMcpProviderScope,
  type ExternalMcpServerConfig,
} from "@t3tools/contracts";
type CursorMcpServerConfig =
  | {
      readonly command: string;
      readonly args?: Array<string>;
      readonly env?: Record<string, string>;
    }
  | {
      readonly url: string;
      readonly headers?: Record<string, string>;
    };
import type * as EffectAcpSchema from "effect-acp/schema";

type ClaudeMcpServerEntry =
  | {
      readonly type?: "stdio";
      readonly command: string;
      readonly args?: Array<string>;
      readonly env?: Record<string, string>;
    }
  | {
      readonly type: "http" | "sse";
      readonly url: string;
      readonly headers?: Record<string, string>;
    };

/**
 * Filter enabled, non-reserved external MCP servers targeting `providerScope`.
 */
export function filterExternalMcpServersForProvider(
  servers: ReadonlyArray<ExternalMcpServerConfig> | undefined,
  providerScope: Exclude<ExternalMcpProviderScope, "all">,
): ReadonlyArray<ExternalMcpServerConfig> {
  if (!servers || servers.length === 0) return [];
  const seen = new Set<string>();
  const result: ExternalMcpServerConfig[] = [];
  for (const server of servers) {
    if (!server.enabled) continue;
    const normalizedId = server.id.trim().toLowerCase();
    if (!normalizedId || RESERVED_EXTERNAL_MCP_IDS.has(normalizedId)) continue;
    if (seen.has(normalizedId)) continue;
    const scopes = server.providerScopes.length === 0 ? ["all"] : server.providerScopes;
    if (!scopes.includes("all") && !scopes.includes(providerScope)) continue;
    seen.add(normalizedId);
    result.push(server);
  }
  return result;
}

/**
 * Convert external MCP servers into Claude Code `--mcp-config` entries.
 */
export function toClaudeExternalMcpServers(
  servers: ReadonlyArray<ExternalMcpServerConfig> | undefined,
): Record<string, ClaudeMcpServerEntry> {
  const result: Record<string, ClaudeMcpServerEntry> = {};
  for (const server of filterExternalMcpServersForProvider(servers, "claude")) {
    if (server.transport === "stdio") {
      if (!server.command) continue;
      result[server.id] = {
        type: "stdio",
        command: server.command,
        ...(server.args && server.args.length > 0 ? { args: [...server.args] } : {}),
        ...(server.env && Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {}),
      };
    } else if (server.url) {
      result[server.id] = {
        type: server.transport,
        url: server.url,
        ...(server.headers && Object.keys(server.headers).length > 0
          ? { headers: { ...server.headers } }
          : {}),
      };
    }
  }
  return result;
}

/**
 * Convert external MCP servers into Cursor Agent SDK `mcpServers` entries.
 */
export function toCursorExternalMcpServers(
  servers: ReadonlyArray<ExternalMcpServerConfig> | undefined,
): Record<string, CursorMcpServerConfig> {
  const result: Record<string, CursorMcpServerConfig> = {};
  for (const server of filterExternalMcpServersForProvider(servers, "cursor")) {
    if (server.transport === "stdio") {
      if (!server.command) continue;
      result[server.id] = {
        command: server.command,
        ...(server.args && server.args.length > 0 ? { args: [...server.args] } : {}),
        ...(server.env && Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {}),
      };
    } else if (server.url) {
      result[server.id] = {
        url: server.url,
        ...(server.headers && Object.keys(server.headers).length > 0
          ? { headers: { ...server.headers } }
          : {}),
      };
    }
  }
  return result;
}

/**
 * Convert external MCP servers into ACP (`EffectAcpSchema.McpServer`) entries.
 */
export function toAcpExternalMcpServers(
  servers: ReadonlyArray<ExternalMcpServerConfig> | undefined,
  providerScope: Exclude<ExternalMcpProviderScope, "all"> = "acp",
): ReadonlyArray<EffectAcpSchema.McpServer> {
  const result: EffectAcpSchema.McpServer[] = [];
  for (const server of filterExternalMcpServersForProvider(servers, providerScope)) {
    if (server.transport === "stdio") {
      if (!server.command) continue;
      result.push({
        name: server.id,
        command: server.command,
        args: [...(server.args ?? [])],
        env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
      } as unknown as EffectAcpSchema.McpServer);
    } else if (server.url) {
      result.push({
        type: server.transport === "sse" ? "sse" : "http",
        name: server.id,
        url: server.url,
        headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
      });
    }
  }
  return result;
}
