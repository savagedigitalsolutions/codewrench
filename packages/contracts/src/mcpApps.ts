import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Unified external MCP connector configuration synced across every provider
 * harness (Claude, Codex, Gemini, Antigravity, Cursor) and importable via the
 * 1-Prompt Config Migrator.
 */
export const ExternalMcpTransport = Schema.Literals(["stdio", "http", "sse"]);
export type ExternalMcpTransport = typeof ExternalMcpTransport.Type;

export const ExternalMcpSource = Schema.Literals([
  "manual",
  "claude-desktop",
  "claude-code",
  "cursor",
  "windsurf",
  "antigravity",
  "vscode",
]);
export type ExternalMcpSource = typeof ExternalMcpSource.Type;

export const ExternalMcpProviderScope = Schema.Literals([
  "all",
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "cursor",
  "acp",
]);
export type ExternalMcpProviderScope = typeof ExternalMcpProviderScope.Type;

export const ExternalMcpServerConfig = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  transport: ExternalMcpTransport,
  /** For `stdio` transport: executable command (e.g. `npx`, `uvx`, `node`). */
  command: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  args: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(1024)))),
  env: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isMaxLength(128)),
      Schema.String.check(Schema.isMaxLength(4096)),
    ),
  ),
  /** For `http` / `sse` transport: remote MCP endpoint URL. */
  url: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  headers: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isMaxLength(128)),
      Schema.String.check(Schema.isMaxLength(4096)),
    ),
  ),
  source: ExternalMcpSource.pipe(Schema.withDecodingDefault(Effect.succeed("manual" as const))),
  /** Optional provider scopes; empty or `["all"]` attaches to every provider. */
  providerScopes: Schema.Array(ExternalMcpProviderScope).pipe(
    Schema.withDecodingDefault(Effect.succeed(["all"] as ReadonlyArray<ExternalMcpProviderScope>)),
  ),
  /** Optional human note or imported source file path. */
  note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400))),
});
export type ExternalMcpServerConfig = typeof ExternalMcpServerConfig.Type;

/**
 * SEP-1865 (`ui://`) MCP App interactive resource payload.
 */
export const McpAppCsp = Schema.Struct({
  connectDomains: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(256)))),
  resourceDomains: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(256)))),
});
export type McpAppCsp = typeof McpAppCsp.Type;

export const McpAppResource = Schema.Struct({
  uri: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  mimeType: Schema.String.check(Schema.isMaxLength(128)),
  html: Schema.String,
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  prefersBorder: Schema.optionalKey(Schema.Boolean),
  csp: Schema.optionalKey(McpAppCsp),
  toolName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  toolInput: Schema.optionalKey(Schema.Unknown),
  toolResult: Schema.optionalKey(Schema.Unknown),
});
export type McpAppResource = typeof McpAppResource.Type;

export const RESERVED_EXTERNAL_MCP_IDS: ReadonlySet<string> = new Set(["t3-code", "codewrench"]);
