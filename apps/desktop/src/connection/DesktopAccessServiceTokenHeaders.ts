import {
  accessOriginKey,
  catalogBindingsFromDocument,
  CF_ACCESS_CLIENT_ID_HEADER,
  CF_ACCESS_CLIENT_SECRET_HEADER,
  type AccessServiceToken,
} from "@t3tools/client-runtime/connection";
import { ConnectionCatalogDocument } from "@t3tools/client-runtime/platform";
import * as Electron from "electron";
import * as Schema from "effect/Schema";

const decodeConnectionCatalogDocument = Schema.decodeUnknownSync(ConnectionCatalogDocument);

const tokensByOrigin = new Map<string, AccessServiceToken>();
let installed = false;

function lookup(url: string): AccessServiceToken | null {
  const origin = accessOriginKey(url);
  return origin === null ? null : (tokensByOrigin.get(origin) ?? null);
}

function install(session: Electron.Session): void {
  if (installed) {
    return;
  }
  installed = true;
  session.webRequest.onBeforeSendHeaders((details, callback) => {
    const token = lookup(details.url);
    if (token !== null) {
      details.requestHeaders[CF_ACCESS_CLIENT_ID_HEADER] = token.clientId;
      details.requestHeaders[CF_ACCESS_CLIENT_SECRET_HEADER] = token.clientSecret;
    }
    callback({ requestHeaders: details.requestHeaders });
  });
}

/** Keep Chromium HTTP and WebSocket upgrades in step with the saved catalog. */
export function applyAccessServiceTokenCatalog(catalogJson: string | null | undefined): void {
  try {
    install(Electron.session.defaultSession);
  } catch {
    // App is not ready yet; the next catalog read/write installs the hook.
  }
  if (catalogJson === null || catalogJson === undefined || catalogJson.trim() === "") {
    tokensByOrigin.clear();
    return;
  }
  try {
    const document = decodeConnectionCatalogDocument(JSON.parse(catalogJson));
    tokensByOrigin.clear();
    for (const binding of catalogBindingsFromDocument(document)) {
      tokensByOrigin.set(binding.origin, binding.token);
    }
  } catch {
    // A corrupt catalog must not drop headers already in use.
  }
}
