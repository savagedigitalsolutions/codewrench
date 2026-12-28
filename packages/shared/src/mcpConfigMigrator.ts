import {
  RESERVED_EXTERNAL_MCP_IDS,
  type ExternalMcpServerConfig,
  type ExternalMcpSource,
  type ExternalMcpTransport,
} from "@t3tools/contracts";

export interface McpMigrationWarning {
  readonly serverKey: string;
  readonly reason: string;
}

export interface McpMigrationResult {
  readonly detectedSource: ExternalMcpSource;
  readonly servers: ReadonlyArray<ExternalMcpServerConfig>;
  readonly warnings: ReadonlyArray<McpMigrationWarning>;
}

const SECRET_KEY_PATTERN = /(token|secret|key|password|auth|bearer|credential)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
      result[key] = String(entry);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function asStringArray(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter(
      (entry): entry is string | number | boolean =>
        typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean",
    )
    .map((entry) => String(entry));
  return items.length > 0 ? items : undefined;
}

/**
 * Extract a JSON object from raw pasted text (supports bare JSON or markdown
 * fenced ```json blocks from Claude / Cursor / Antigravity / VS Code).
 */
function extractJsonPayload(rawInput: string): string {
  const trimmed = rawInput.trim();
  const fenced = /```(?:json|jsonc)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  // Strip trailing commas in JSONC configs (common in VS Code `.vscode/mcp.json`).
  return candidate.replace(/,\s*([}\]])/g, "$1");
}

function slugifyServerId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

function inferSource(root: Record<string, unknown>, hint?: ExternalMcpSource): ExternalMcpSource {
  if (hint && hint !== "manual") return hint;
  if ("servers" in root && !("mcpServers" in root)) return "vscode";
  if ("projects" in root || "hasCompletedOnboarding" in root) return "claude-code";
  if ("globalShortcut" in root) return "claude-desktop";
  if ("mcpServers" in root) {
    const servers = root.mcpServers;
    if (isRecord(servers)) {
      for (const entry of Object.values(servers)) {
        if (isRecord(entry) && "serverUrl" in entry) return "antigravity";
      }
    }
    return "cursor";
  }
  return hint ?? "manual";
}

function resolveTransportAndEndpoint(entry: Record<string, unknown>): {
  readonly transport: ExternalMcpTransport;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly url?: string;
} | null {
  const rawType = typeof entry.type === "string" ? entry.type.trim().toLowerCase() : "";
  const urlCandidate =
    typeof entry.url === "string"
      ? entry.url.trim()
      : typeof entry.serverUrl === "string"
        ? entry.serverUrl.trim()
        : typeof entry.httpUrl === "string"
          ? entry.httpUrl.trim()
          : "";
  const commandCandidate = typeof entry.command === "string" ? entry.command.trim() : "";

  if (urlCandidate.length > 0) {
    const transport: ExternalMcpTransport =
      rawType === "sse" || /\/sse(?:$|\?)/i.test(urlCandidate) ? "sse" : "http";
    return { transport, url: urlCandidate };
  }

  if (commandCandidate.length > 0) {
    const args = asStringArray(entry.args);
    return {
      transport: "stdio",
      command: commandCandidate,
      ...(args ? { args } : {}),
    };
  }

  return null;
}

/**
 * Parse and normalize MCP server definitions pasted or loaded from Claude
 * Desktop, Claude Code, Cursor, Antigravity, Windsurf, or VS Code configs.
 */
export function parseExternalMcpConfig(
  rawInput: string,
  options?: { readonly sourceHint?: ExternalMcpSource },
): McpMigrationResult {
  const jsonText = extractJsonPayload(rawInput);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    throw new Error(
      `Could not parse MCP config JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!isRecord(parsed)) {
    throw new Error("Expected a JSON object containing `mcpServers` or `servers`.");
  }

  const detectedSource = inferSource(parsed, options?.sourceHint);
  const warnings: McpMigrationWarning[] = [];

  // Support standard `{ mcpServers: { ... } }`, VS Code `{ servers: { ... } }`,
  // Claude Code `{ projects: { "/path": { mcpServers: { ... } } } }`,
  // or a direct `{ "my-server": { command: ... } }` dictionary.
  const collectedMaps: Array<{ readonly map: Record<string, unknown>; readonly note?: string }> =
    [];

  if (isRecord(parsed.mcpServers)) {
    collectedMaps.push({ map: parsed.mcpServers });
  }
  if (isRecord(parsed.servers)) {
    collectedMaps.push({ map: parsed.servers });
  }
  if (isRecord(parsed.projects)) {
    for (const [projectPath, projectConfig] of Object.entries(parsed.projects)) {
      if (isRecord(projectConfig) && isRecord(projectConfig.mcpServers)) {
        collectedMaps.push({
          map: projectConfig.mcpServers,
          note: `Imported from project ${projectPath}`,
        });
      }
    }
  }
  if (collectedMaps.length === 0) {
    // Check if the root itself is a direct map of server entries
    const looksLikeDirectMap = Object.values(parsed).some(
      (entry) =>
        isRecord(entry) &&
        ("command" in entry || "url" in entry || "serverUrl" in entry || "httpUrl" in entry),
    );
    if (looksLikeDirectMap) {
      collectedMaps.push({ map: parsed });
    }
  }

  const byId = new Map<string, ExternalMcpServerConfig>();

  for (const { map, note } of collectedMaps) {
    for (const [rawName, rawEntry] of Object.entries(map)) {
      if (!isRecord(rawEntry)) {
        warnings.push({ serverKey: rawName, reason: "Entry is not an object; skipped." });
        continue;
      }
      const id = slugifyServerId(rawName);
      if (!id) {
        warnings.push({ serverKey: rawName, reason: "Empty server identifier; skipped." });
        continue;
      }
      if (RESERVED_EXTERNAL_MCP_IDS.has(id)) {
        warnings.push({
          serverKey: rawName,
          reason: `Reserved built-in server id "${id}"; skipped.`,
        });
        continue;
      }
      const resolved = resolveTransportAndEndpoint(rawEntry);
      if (!resolved) {
        warnings.push({
          serverKey: rawName,
          reason: "Missing `command` (stdio) or `url`/`serverUrl` (http/sse); skipped.",
        });
        continue;
      }

      const env = asStringRecord(rawEntry.env);
      const headers = asStringRecord(rawEntry.headers);
      const disabled = rawEntry.disabled === true || rawEntry.enabled === false;

      byId.set(id, {
        id,
        name: rawName.trim(),
        enabled: !disabled,
        transport: resolved.transport,
        ...(resolved.command ? { command: resolved.command } : {}),
        ...(resolved.args ? { args: resolved.args } : {}),
        ...(env ? { env } : {}),
        ...(resolved.url ? { url: resolved.url } : {}),
        ...(headers ? { headers } : {}),
        source: detectedSource,
        providerScopes: ["all"],
        ...(note ? { note } : {}),
      });
    }
  }

  return {
    detectedSource,
    servers: Array.from(byId.values()),
    warnings,
  };
}

/**
 * Merge newly imported MCP servers into an existing list without losing
 * unrelated entries. Matching IDs are updated in place when `overwrite` is true, but keep the
 * scopes chosen for them: no imported format carries any.
 */
export function mergeExternalMcpServers(
  existing: ReadonlyArray<ExternalMcpServerConfig>,
  imported: ReadonlyArray<ExternalMcpServerConfig>,
  options?: { readonly overwriteExisting?: boolean },
): {
  readonly merged: ReadonlyArray<ExternalMcpServerConfig>;
  readonly added: number;
  readonly updated: number;
  readonly skipped: number;
} {
  const overwrite = options?.overwriteExisting ?? true;
  const order: string[] = [];
  const byId = new Map<string, ExternalMcpServerConfig>();

  for (const server of existing) {
    order.push(server.id);
    byId.set(server.id, server);
  }

  let added = 0;
  let updated = 0;
  let skipped = 0;

  for (const candidate of imported) {
    if (RESERVED_EXTERNAL_MCP_IDS.has(candidate.id)) {
      skipped += 1;
      continue;
    }
    if (!byId.has(candidate.id)) {
      order.push(candidate.id);
      byId.set(candidate.id, candidate);
      added += 1;
    } else if (overwrite) {
      // Pasting a config again must not hand an app kept to one user of it to every agent.
      const providerScopes = byId.get(candidate.id)?.providerScopes ?? candidate.providerScopes;
      byId.set(candidate.id, { ...candidate, providerScopes });
      updated += 1;
    } else {
      skipped += 1;
    }
  }

  return {
    merged: order.map((id) => byId.get(id)!),
    added,
    updated,
    skipped,
  };
}

/**
 * Mask secret-looking environment/header values when rendering config previews.
 */
export function redactMcpRecord(
  values: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (!values) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    out[key] = SECRET_KEY_PATTERN.test(key) && value.length > 0 ? "••••••••" : value;
  }
  return out;
}
