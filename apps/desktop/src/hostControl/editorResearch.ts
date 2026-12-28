// @effect-diagnostics globalFetch:off -- Electron main uses an isolated credential-free request with a byte-limited stream and session cancellation.
import { decodeHtmlReference } from "./htmlEntities.ts";

// Both www aliases redirect. Pin the public destinations and never trust page-supplied URLs.
const sites = {
  studios: "https://example.com/",
  solutions: "https://northwind.example/",
};
/** The commands that name these sites, so local dictation knows the names (see `editorWorkflow.ts`). */
export const siteCommandHints = "research Acme Studio, open Northwind Labs website";
export const publicSiteUrl = (site: keyof typeof sites) => sites[site];
const maxBytes = 512 * 1024;

function plainText(raw: string, limit: number) {
  const text = raw
    .replace(/&(#x[\da-f]+|#\d+|[a-z][a-z\d]*);/gi, (_, key: string) => {
      const decoded = decodeHtmlReference(key);
      return /\p{C}/u.test(decoded) && !/^[\t\n\r]+$/u.test(decoded) ? "\ufffd" : decoded;
    })
    .replace(/\s+/gu, " ")
    .trim();
  if (text.length > limit || /[<>\ufffd\p{C}]|(?:javascript|data|file|https?):/iu.test(text))
    return "";
  return text;
}

// Scan only head metadata. Consume whole quoted attributes and skip inert/raw text blocks
// so embedded tag-shaped strings cannot supply metadata. Stop on unfamiliar markup.
function metadata(html: string, url: string) {
  const tag = /<([a-z]+)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/iy;
  let title = "";
  let description = "";
  let offset = 0;
  while (offset < html.length) {
    const start = html.indexOf("<", offset);
    if (start < 0 || html.slice(offset, start).trim()) break;
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      if (end < 0) break;
      offset = end + 3;
      continue;
    }
    if (html.slice(start, start + 9).toLowerCase() === "<!doctype") {
      const end = html.indexOf(">", start);
      if (end < 0) break;
      offset = end + 1;
      continue;
    }
    tag.lastIndex = start;
    const match = tag.exec(html);
    if (!match) break;
    offset = tag.lastIndex;
    const name = match[1]!.toLowerCase();
    if (["html", "head", "base", "link"].includes(name)) continue;
    if (name === "meta") {
      const attrs = new Map<string, string>();
      for (const attr of match[2]!.matchAll(
        /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
      )) {
        attrs.set(attr[1]!.toLowerCase(), attr[2] ?? attr[3] ?? attr[4] ?? "");
      }
      if (attrs.get("name")?.toLowerCase() === "description") {
        description ||= plainText(attrs.get("content") ?? "", 320);
      }
      continue;
    }
    if (!["script", "style", "noscript", "title"].includes(name)) break;
    const close = new RegExp(`</${name}\\s*>`, "ig");
    close.lastIndex = offset;
    const end = close.exec(html);
    if (!end) break;
    if (name === "title") title ||= plainText(html.slice(offset, end.index), 160);
    offset = close.lastIndex;
  }
  return title ? [title, url, description].filter(Boolean).join("\n") : null;
}

/** Untrusted document text only. Never pass the result to a command or instruction parser. */
export async function researchSite(
  site: "studios" | "solutions",
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted || (site !== "studios" && site !== "solutions")) return null;
  const url = sites[site];
  const request = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  try {
    const response = await fetch(url, {
      redirect: "error",
      credentials: "omit",
      headers: { Accept: "text/html" },
      signal: request,
    });
    const reader = response.body?.getReader();
    if (!reader) return null;
    const cancel = () => {
      void reader.cancel().catch(() => {});
    };
    request.addEventListener("abort", cancel, { once: true });
    try {
      if (
        response.status !== 200 ||
        response.redirected ||
        response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/html"
      )
        return null;
      const decoder = new TextDecoder();
      let bytes = 0;
      let html = "";
      while (!request.aborted) {
        const { done, value } = await reader.read();
        if (request.aborted) return null;
        if (done) return metadata(html + decoder.decode(), url);
        bytes += value.byteLength;
        if (bytes > maxBytes) return null;
        html += decoder.decode(value, { stream: true });
      }
      return null;
    } finally {
      request.removeEventListener("abort", cancel);
      cancel();
    }
  } catch {
    return null;
  }
}
