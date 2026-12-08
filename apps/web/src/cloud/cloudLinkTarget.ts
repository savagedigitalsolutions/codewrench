import type { ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import type { CloudLinkTarget } from "./linkEnvironment";

export function cloudLinkTarget(entry: ConnectionCatalogEntry): CloudLinkTarget | null {
  const target = entry.target;
  if (target._tag === "PrimaryConnectionTarget")
    return {
      environmentId: target.environmentId,
      label: target.label,
      httpBaseUrl: target.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
    };
  const profile = Option.getOrNull(entry.profile);
  if (isDesktopLocalConnectionTarget(target) && profile?._tag === "BearerConnectionProfile")
    return {
      environmentId: target.environmentId,
      label: target.label,
      connectionId: target.connectionId,
      httpBaseUrl: profile.httpBaseUrl,
      wsBaseUrl: profile.wsBaseUrl,
    };
  return null;
}
