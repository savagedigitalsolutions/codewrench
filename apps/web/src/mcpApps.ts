import type { McpAppCsp, McpAppResource } from "@t3tools/contracts";

export const MCP_APP_PROTOCOL_VERSION = "2026-01-26";
const MCP_APP_MIN_HEIGHT_PX = 180;
const MCP_APP_MAX_HEIGHT_PX = 960;
export const MCP_APP_DEFAULT_HEIGHT_PX = 360;

export interface McpAppJsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asStringArray(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return out.length > 0 ? out : undefined;
}

function parseCsp(value: unknown): McpAppCsp | undefined {
  if (!isRecord(value)) return undefined;
  const connectDomains = asStringArray(value.connectDomains);
  const resourceDomains = asStringArray(value.resourceDomains);
  const frameDomains = asStringArray(value.frameDomains);
  if (!connectDomains && !resourceDomains && !frameDomains) return undefined;
  return {
    ...(connectDomains ? { connectDomains } : {}),
    ...(resourceDomains ? { resourceDomains } : {}),
    ...(frameDomains ? { frameDomains } : {}),
  };
}

/**
 * Inspect an MCP dynamic tool result/output payload for a SEP-1865 `ui://`
 * interactive app resource. Supports:
 * 1. Direct `{ uri: "ui://...", html / text }` resource objects
 * 2. MCP `content` arrays with `{ type: "resource", resource: { uri: "ui://...", text, mimeType } }`
 * 3. Tool results with `_meta.ui.resourceUri` + inline HTML in `structuredContent` or `content`
 */
export function extractMcpAppResource(payload: unknown): McpAppResource | null {
  if (!isRecord(payload)) return null;

  // Case 1: direct resource object
  if (typeof payload.uri === "string" && payload.uri.startsWith("ui://")) {
    const html =
      typeof payload.html === "string"
        ? payload.html
        : typeof payload.text === "string"
          ? payload.text
          : null;
    if (html && html.trim().length > 0) {
      const directCsp = parseCsp(payload.csp);
      return {
        uri: payload.uri,
        mimeType:
          typeof payload.mimeType === "string" ? payload.mimeType : "text/html;profile=mcp-app",
        html,
        ...(typeof payload.title === "string" ? { title: payload.title } : {}),
        ...(directCsp ? { csp: directCsp } : {}),
        ...(typeof payload.prefersBorder === "boolean"
          ? { prefersBorder: payload.prefersBorder }
          : {}),
      };
    }
  }

  // Case 2: MCP `content` array containing an embedded `ui://` resource
  const content = Array.isArray(payload.content) ? payload.content : null;
  if (content) {
    for (const block of content) {
      if (!isRecord(block)) continue;
      const resource = isRecord(block.resource) ? block.resource : block;
      if (typeof resource.uri === "string" && resource.uri.startsWith("ui://")) {
        const html =
          typeof resource.html === "string"
            ? resource.html
            : typeof resource.text === "string"
              ? resource.text
              : null;
        if (html && html.trim().length > 0) {
          const metaUi =
            isRecord(payload._meta) && isRecord(payload._meta.ui) ? payload._meta.ui : undefined;
          const csp = parseCsp(resource.csp ?? metaUi?.csp);
          return {
            uri: resource.uri,
            mimeType:
              typeof resource.mimeType === "string"
                ? resource.mimeType
                : "text/html;profile=mcp-app",
            html,
            ...(typeof resource.title === "string"
              ? { title: resource.title }
              : typeof metaUi?.title === "string"
                ? { title: metaUi.title }
                : {}),
            ...(csp ? { csp } : {}),
            ...(typeof metaUi?.prefersBorder === "boolean"
              ? { prefersBorder: metaUi.prefersBorder }
              : {}),
          };
        }
      }
    }
  }

  // Case 3: `_meta.ui.resourceUri` + `html` on `structuredContent` or `uiResource`
  const metaUi = isRecord(payload._meta) && isRecord(payload._meta.ui) ? payload._meta.ui : null;
  if (metaUi && typeof metaUi.resourceUri === "string" && metaUi.resourceUri.startsWith("ui://")) {
    const structured = isRecord(payload.structuredContent) ? payload.structuredContent : null;
    const html =
      typeof metaUi.html === "string"
        ? metaUi.html
        : typeof structured?.html === "string"
          ? structured.html
          : null;
    if (html && html.trim().length > 0) {
      const csp = parseCsp(metaUi.csp);
      return {
        uri: metaUi.resourceUri,
        mimeType: "text/html;profile=mcp-app",
        html,
        ...(typeof metaUi.title === "string" ? { title: metaUi.title } : {}),
        ...(csp ? { csp } : {}),
        ...(typeof metaUi.prefersBorder === "boolean"
          ? { prefersBorder: metaUi.prefersBorder }
          : {}),
      };
    }
  }

  return null;
}

function sanitizeCspDomain(domain: string): string | null {
  const trimmed = domain.trim();
  if (!trimmed) return null;
  // Disallow CSP directive separators or whitespace injection.
  if (/[;\r\n\s'"]/.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/**
 * Build a strict Content-Security-Policy string for an isolated MCP App iframe.
 */
export function buildMcpAppCspHeader(csp?: McpAppCsp): string {
  const connectDomains = (csp?.connectDomains ?? [])
    .map(sanitizeCspDomain)
    .filter((d): d is string => d !== null);
  const resourceDomains = (csp?.resourceDomains ?? [])
    .map(sanitizeCspDomain)
    .filter((d): d is string => d !== null);

  const directives = [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${resourceDomains.join(" ")}`.trim(),
    `style-src 'unsafe-inline' ${resourceDomains.join(" ")}`.trim(),
    `img-src data: blob: ${resourceDomains.join(" ")}`.trim(),
    `font-src data: ${resourceDomains.join(" ")}`.trim(),
    `connect-src ${connectDomains.length > 0 ? connectDomains.join(" ") : "'none'"}`,
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ];
  return directives.join("; ");
}

/**
 * Wrap an MCP App's HTML with a strict CSP meta tag and baseline theme tokens
 * so it renders cleanly inside a sandboxed `srcDoc` iframe.
 */
export function buildMcpAppSrcDoc(resource: McpAppResource): string {
  const cspHeader = buildMcpAppCspHeader(resource.csp).replaceAll('"', "&quot;");
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${cspHeader}" />`;
  const trimmed = resource.html.trim();

  if (/<head[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<head([^>]*)>/i, `<head$1>\n${cspMeta}`);
  }
  if (/<html[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<html([^>]*)>/i, `<html$1><head>${cspMeta}</head>`);
  }
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
${cspMeta}
<style>
  :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
  body { margin: 0; padding: 12px; background: transparent; }
</style>
</head>
<body>${trimmed}</body>
</html>`;
}

export function clampMcpAppHeight(height: unknown): number {
  if (typeof height !== "number" || !Number.isFinite(height)) {
    return MCP_APP_DEFAULT_HEIGHT_PX;
  }
  return Math.max(MCP_APP_MIN_HEIGHT_PX, Math.min(MCP_APP_MAX_HEIGHT_PX, Math.round(height)));
}

export function isSafeExternalAppUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function parseMcpAppJsonRpcMessage(data: unknown): McpAppJsonRpcRequest | null {
  if (!isRecord(data)) return null;
  if (data.jsonrpc !== "2.0" || typeof data.method !== "string" || data.method.length === 0) {
    return null;
  }
  const id =
    typeof data.id === "string" || typeof data.id === "number" || data.id === null
      ? data.id
      : undefined;
  return {
    jsonrpc: "2.0",
    ...(id !== undefined ? { id } : {}),
    method: data.method,
    ...(isRecord(data.params) ? { params: data.params } : {}),
  };
}
