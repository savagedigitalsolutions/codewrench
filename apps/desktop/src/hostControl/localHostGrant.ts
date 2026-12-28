// @effect-diagnostics nodeBuiltinImport:off -- Windows paths are validated in the Electron main process.
import * as NodePath from "node:path";
import type { EnvironmentId, HostComputerOs } from "@t3tools/contracts";
import { blockedAppCategory, type OwnApp } from "./hostControlPolicy.ts";
import type { HelperApp } from "./helperProtocol.ts";

export interface LocalHostIdentity {
  readonly deviceId: string;
  readonly ownerId: string;
  readonly environmentId: EnvironmentId;
}

export interface LocalHostGrant extends LocalHostIdentity {
  readonly appId: string;
  readonly path?: string;
}

export interface LocalHostAction extends LocalHostIdentity {
  readonly source: "local-owner";
  readonly focus: {
    readonly appId: string;
    readonly pid: number;
    readonly verifiedAt: number;
    readonly target?: string;
  };
}

export interface LocalAuthorization {
  readonly grant: LocalHostGrant;
  readonly focus: LocalHostAction["focus"];
}

export function matchesIdentity(grant: LocalHostGrant, current: LocalHostIdentity | null) {
  return (
    current !== null &&
    grant.ownerId === current.ownerId &&
    grant.deviceId === current.deviceId &&
    grant.environmentId === current.environmentId
  );
}

export function validGrant(grant: LocalHostGrant, os: HostComputerOs, own: OwnApp) {
  const { appId, path } = grant;
  if (
    ![grant.ownerId, grant.deviceId, grant.environmentId, appId].every(
      (value) => typeof value === "string" && value.length > 0 && value.trim() === value,
    )
  )
    return false;
  if (blockedAppCategory({ id: appId, name: appId }, own) !== null) return false;
  if (os === "mac") return path === undefined && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu.test(appId);
  return (
    typeof path === "string" &&
    /^[a-z]:\\/iu.test(path) &&
    NodePath.win32.normalize(path) === path &&
    NodePath.win32.basename(path).toLowerCase() === appId &&
    appId.endsWith(".exe")
  );
}

export function freshFocus({ grant, focus }: LocalAuthorization, now: number) {
  return (
    focus.appId === grant.appId &&
    Number.isSafeInteger(focus.pid) &&
    focus.pid > 0 &&
    Number.isSafeInteger(focus.verifiedAt) &&
    focus.verifiedAt <= now &&
    now - focus.verifiedAt <= 5_000
  );
}

export function matchesFocus(local: LocalAuthorization, app: HelperApp) {
  return app.id === local.grant.appId && app.pid === local.focus.pid;
}
