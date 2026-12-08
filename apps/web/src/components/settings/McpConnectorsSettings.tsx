import type { ExternalMcpServerConfig, ExternalMcpTransport } from "@t3tools/contracts";
import {
  mergeExternalMcpServers,
  parseExternalMcpConfig,
  redactMcpRecord,
} from "@t3tools/shared/mcpConfigMigrator";
import { DownloadIcon, PlugIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useMemo, useState } from "react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export interface McpConnectorsSettingsViewProps {
  readonly servers: ReadonlyArray<ExternalMcpServerConfig>;
  readonly onChange: (next: ReadonlyArray<ExternalMcpServerConfig>) => void;
}

export function McpConnectorsSettingsView(props: McpConnectorsSettingsViewProps) {
  const { servers, onChange } = props;
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);

  const [newName, setNewName] = useState("");
  const [newTransport, setNewTransport] = useState<ExternalMcpTransport>("http");
  const [newEndpoint, setNewEndpoint] = useState("");

  const importPreview = useMemo(() => {
    const trimmed = importText.trim();
    if (!trimmed) return null;
    try {
      return { ok: true as const, result: parseExternalMcpConfig(trimmed) };
    } catch (error) {
      return {
        ok: false as const,
        error: error instanceof Error ? error.message : "Invalid MCP configuration JSON.",
      };
    }
  }, [importText]);

  const handleToggle = (id: string, enabled: boolean) => {
    onChange(servers.map((server) => (server.id === id ? { ...server, enabled } : server)));
  };

  const handleRemove = (id: string) => {
    onChange(servers.filter((server) => server.id !== id));
  };

  const handleAddManual = () => {
    const trimmedName = newName.trim();
    const trimmedEndpoint = newEndpoint.trim();
    if (!trimmedName || !trimmedEndpoint) return;
    const id = trimmedName
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!id || id === "t3-code") return;

    const entry: ExternalMcpServerConfig =
      newTransport === "stdio"
        ? (() => {
            const parts = trimmedEndpoint.split(/\s+/).filter(Boolean);
            const [command = trimmedEndpoint, ...args] = parts;
            return {
              id,
              name: trimmedName,
              enabled: true,
              transport: "stdio",
              command,
              ...(args.length > 0 ? { args } : {}),
              source: "manual",
              providerScopes: ["all"],
            };
          })()
        : {
            id,
            name: trimmedName,
            enabled: true,
            transport: newTransport,
            url: trimmedEndpoint,
            source: "manual",
            providerScopes: ["all"],
          };

    const { merged } = mergeExternalMcpServers(servers, [entry], { overwriteExisting: true });
    onChange(merged);
    setNewName("");
    setNewEndpoint("");
  };

  const handleImport = () => {
    setImportError(null);
    setImportNotice(null);
    if (!importPreview) return;
    if (!importPreview.ok) {
      setImportError(importPreview.error);
      return;
    }
    if (importPreview.result.servers.length === 0) {
      setImportError("No importable MCP servers found in the pasted configuration.");
      return;
    }
    const merged = mergeExternalMcpServers(servers, importPreview.result.servers, {
      overwriteExisting: true,
    });
    onChange(merged.merged);
    setImportText("");
    setImportNotice(
      `Imported ${merged.added} new and updated ${merged.updated} server(s) from ${importPreview.result.detectedSource}.`,
    );
  };

  return (
    <section className="space-y-4 rounded-xl border border-border/70 bg-card/50 p-4">
      <div className="space-y-4">
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">
              Connected MCP servers ({servers.length})
            </span>
          </div>

          {servers.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border/60 p-3 text-xs text-muted-foreground">
              No external MCP servers configured yet. Add one below or paste an existing config from
              Claude Desktop, Claude Code, Cursor, Antigravity, Windsurf, or VS Code.
            </div>
          ) : (
            <div className="divide-y divide-border/50 rounded-lg border border-border/60">
              {servers.map((server) => {
                const redactedEnv = redactMcpRecord(server.env);
                const endpoint =
                  server.transport === "stdio"
                    ? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")
                    : (server.url ?? "");
                return (
                  <div
                    key={server.id}
                    className="flex items-start justify-between gap-3 p-3"
                    data-testid={`mcp-connector-${server.id}`}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <PlugIcon className="size-3.5 text-primary" />
                        <span className="text-xs font-medium text-foreground">{server.name}</span>
                        <Badge variant="outline">{server.transport}</Badge>
                        <Badge variant="secondary">{server.source}</Badge>
                      </div>
                      <p className="truncate font-mono text-2xs text-muted-foreground">
                        {endpoint}
                      </p>
                      {Object.keys(redactedEnv).length > 0 ? (
                        <p className="font-mono text-3xs text-muted-foreground">
                          env:{" "}
                          {Object.entries(redactedEnv)
                            .map(([k, v]) => `${k}=${v}`)
                            .join(", ")}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Switch
                        checked={server.enabled}
                        onCheckedChange={(checked) => handleToggle(server.id, checked)}
                        aria-label={`Toggle ${server.name}`}
                      />
                      <Button
                        size="xs"
                        variant="ghost"
                        type="button"
                        onClick={() => handleRemove(server.id)}
                        aria-label={`Remove ${server.name}`}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3">
          <div className="text-xs font-medium text-foreground">Add connector manually</div>
          <div className="grid gap-2 sm:grid-cols-4">
            <input
              type="text"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              placeholder="Name (e.g. linear)"
              aria-label="MCP connector name"
              className="rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:ring-1 focus:ring-ring"
            />
            <select
              value={newTransport}
              onChange={(event) => setNewTransport(event.target.value as ExternalMcpTransport)}
              aria-label="MCP connector transport"
              className="rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:ring-1 focus:ring-ring"
            >
              <option value="http">HTTP (Streamable)</option>
              <option value="sse">SSE</option>
              <option value="stdio">Stdio Command</option>
            </select>
            <input
              type="text"
              value={newEndpoint}
              onChange={(event) => setNewEndpoint(event.target.value)}
              placeholder={
                newTransport === "stdio"
                  ? "npx -y @linear/mcp-server"
                  : "https://mcp.example.com/mcp"
              }
              aria-label="MCP connector endpoint"
              className="rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground outline-none focus:ring-1 focus:ring-ring sm:col-span-2"
            />
          </div>
          <div className="flex justify-end">
            <Button
              size="xs"
              variant="outline"
              type="button"
              onClick={handleAddManual}
              disabled={!newName.trim() || !newEndpoint.trim()}
            >
              <PlusIcon className="size-3" />
              Add MCP Server
            </Button>
          </div>
        </div>

        <div className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-xs font-medium text-foreground">
                1-Click Config Migrator (Claude / Cursor / Antigravity / VS Code)
              </div>
              <p className="text-2xs text-muted-foreground">
                Paste any <code>mcpServers</code> or <code>servers</code> JSON block to import into
                CodeWrench.
              </p>
            </div>
          </div>

          <textarea
            value={importText}
            onChange={(event) => {
              setImportText(event.target.value);
              setImportError(null);
            }}
            rows={4}
            placeholder='{"mcpServers": {"linear": {"command": "npx", "args": ["-y", "@linear/mcp-server"]}}}'
            aria-label="Paste MCP JSON configuration"
            className="w-full rounded-md border border-input bg-background p-2 font-mono text-xs text-foreground outline-none focus:ring-1 focus:ring-ring"
          />

          {importPreview && importPreview.ok ? (
            <p className="text-2xs text-muted-foreground">
              Detected <strong>{importPreview.result.detectedSource}</strong> config with{" "}
              <strong>{importPreview.result.servers.length}</strong> server(s)
              {importPreview.result.warnings.length > 0
                ? ` (${importPreview.result.warnings.length} skipped)`
                : ""}
              .
            </p>
          ) : null}

          {importError ? <p className="text-2xs text-destructive">{importError}</p> : null}
          {importNotice ? <p className="text-2xs text-primary">{importNotice}</p> : null}

          <div className="flex justify-end">
            <Button
              size="xs"
              variant="default"
              type="button"
              onClick={handleImport}
              disabled={!importText.trim()}
            >
              <DownloadIcon className="size-3" />
              Import MCP Config
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}

export function McpConnectorsSettings() {
  const servers = useScopedSettings((settings) => settings.externalMcpServers);
  const updateScopedSettings = useUpdateScopedSettings();

  return (
    <McpConnectorsSettingsView
      servers={servers}
      onChange={(next) => {
        updateScopedSettings({ externalMcpServers: next });
      }}
    />
  );
}
