// @effect-diagnostics nodeBuiltinImport:off globalDate:off - synchronous, called while building SDK query options.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Writes an MCP server config to an owner-only file and returns its path.
 *
 * The Claude SDK turns an `mcpServers` option into `--mcp-config '<json>'` on
 * the CLI's command line, and `/proc/<pid>/cmdline` is readable by every local
 * user, so a bearer header there leaks the session token. The CLI reads the
 * same flag from a file, so callers pass this path through `extraArgs` instead.
 * The name is a hash of the content: one file per distinct token, rewritten
 * (not duplicated) on reuse. The CLI reads it once at startup; files untouched
 * for a day belong to dead sessions and are swept on the next write.
 */
export function writeClaudeMcpConfigFile(mcpServers: object): string {
  const dir = NodePath.join(NodeOS.tmpdir(), `t3-claude-mcp-${NodeOS.userInfo().uid}`);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  NodeFS.chmodSync(dir, 0o700);
  const content = JSON.stringify({ mcpServers });
  const file = NodePath.join(
    dir,
    `${NodeCrypto.createHash("sha256").update(content).digest("hex").slice(0, 24)}.json`,
  );
  NodeFS.writeFileSync(file, content, { mode: 0o600 });
  NodeFS.chmodSync(file, 0o600);
  sweepStaleFiles(dir, file);
  return file;
}

function sweepStaleFiles(dir: string, keep: string): void {
  const cutoff = Date.now() - STALE_AFTER_MS;
  try {
    for (const name of NodeFS.readdirSync(dir)) {
      const path = NodePath.join(dir, name);
      if (path === keep || !name.endsWith(".json")) continue;
      if (NodeFS.statSync(path).mtimeMs < cutoff) NodeFS.rmSync(path, { force: true });
    }
  } catch {
    // Best effort: a racing sweep from another process is harmless.
  }
}
