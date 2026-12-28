import {
  type BlockedCategory,
  blockedCategoryOfAppId,
  blockedCategoryOfAppName,
  blockedTitleCategory,
  strictestCategory,
} from "@t3tools/shared/blockedApps";

import { mayShowSites } from "./browserApps.ts";
import type { HelperApp, HelperWindowInfo } from "./helperProtocol.ts";

/**
 * What an agent may never touch on the owner's computer. Mail, messaging, password managers,
 * banking, system settings and CodeWrench itself are refused outright: client messages are
 * sent by a person, and an agent must not grant itself permissions or approve its own session.
 * Terminals, and editors with one inside, are refused unless the owner ticks the box in the approval
 * dialog for that session.
 *
 * Apps are matched by bundle id (Mac) or executable name (Windows), and also by name, so an app
 * the list misses by id is still caught by what it calls itself. Window titles catch the same
 * things open in a browser tab. The lists are in `@t3tools/shared/blockedApps`. This is a net under the real protection, the owner's approval of
 * named apps and the banner while it runs, not a replacement for it.
 */
export const BLOCKED_CATEGORY_LABELS: Readonly<Record<BlockedCategory, string>> = {
  mail: "email",
  messaging: "messaging",
  passwords: "password manager",
  banking: "banking or payments",
  system: "system settings and security",
  codewrench: "CodeWrench itself",
  terminal: "terminal",
};

export interface PolicyApp {
  readonly id: string;
  readonly name: string;
  readonly pid?: number;
}

/** CodeWrench's own process and ids, blocked like the rest. */
export interface OwnApp {
  readonly ownAppIds?: ReadonlyArray<string>;
  readonly ownPids?: ReadonlyArray<number>;
}

/** The category an app falls in, or null when an agent may be given it. */
export function blockedAppCategory(app: PolicyApp, options: OwnApp = {}): BlockedCategory | null {
  const id = app.id.toLowerCase();
  if (app.pid !== undefined && options.ownPids?.includes(app.pid)) return "codewrench";
  if (options.ownAppIds?.some((own) => own.toLowerCase() === id)) return "codewrench";
  return strictestCategory([blockedCategoryOfAppId(id), blockedCategoryOfAppName(app.name)]);
}

/** Whether a blocked category can still be allowed for one session by the owner's choice. */
export const isOptInCategory = (category: BlockedCategory): boolean => category === "terminal";

export interface SessionApps {
  /** Lower-case ids and names the owner approved. */
  readonly approved: ReadonlySet<string>;
  /** The owner ticked "also allow terminals" for this session. */
  readonly allowTerminals: boolean;
}

export const approvedAppSet = (apps: ReadonlyArray<PolicyApp | string>): ReadonlySet<string> =>
  new Set(
    apps.flatMap((app) =>
      typeof app === "string"
        ? [app.toLowerCase()]
        : [app.id.toLowerCase(), app.name.toLowerCase()],
    ),
  );

/** Whether this app may be shown to and driven by the agent in this session. */
export function isAppAllowed(app: PolicyApp, session: SessionApps, options: OwnApp = {}): boolean {
  const category = blockedAppCategory(app, options);
  if (category !== null && !(isOptInCategory(category) && session.allowTerminals)) return false;
  return session.approved.has(app.id.toLowerCase()) || session.approved.has(app.name.toLowerCase());
}

export type WindowVerdict =
  | { readonly ok: true; readonly app: HelperApp }
  | { readonly ok: false; readonly reason: string };

/**
 * Whether the agent may act on this window: it must belong to an app the owner approved, that
 * app must not be blocked, and its title must not name a blocked page. Where the page's address is
 * known, `blockedPage` judges by that instead of by the title.
 */
export function checkWindow(
  window: HelperWindowInfo,
  session: SessionApps,
  options: OwnApp = {},
  blockedPage: (title: string | null) => BlockedCategory | null = (title) =>
    blockedTitleCategory(title, window.app !== null && mayShowSites(window.app, title)),
): WindowVerdict {
  const app = window.app;
  if (app === null) return { ok: false, reason: "There is no app window there." };
  if (window.elevated) {
    return {
      ok: false,
      reason: `${app.name} is running as administrator, so CodeWrench cannot control it. Windows does not let a normal app drive an elevated one.`,
    };
  }
  const category = blockedAppCategory(app, options);
  if (category !== null && !(isOptInCategory(category) && session.allowTerminals)) {
    return {
      ok: false,
      reason: `${app.name} is blocked: agents never control ${BLOCKED_CATEGORY_LABELS[category]} apps.`,
    };
  }
  if (
    !session.approved.has(app.id.toLowerCase()) &&
    !session.approved.has(app.name.toLowerCase())
  ) {
    return {
      ok: false,
      reason: `${app.name} is not one of the apps approved for this session. Start a new session that names it.`,
    };
  }
  const titleCategory = blockedPage(window.title);
  if (titleCategory !== null) {
    return {
      ok: false,
      reason: `This ${app.name} window looks like ${BLOCKED_CATEGORY_LABELS[titleCategory]}, which agents never control.`,
    };
  }
  return { ok: true, app };
}
