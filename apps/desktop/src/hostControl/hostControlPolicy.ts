import type { HelperApp, HelperWindowInfo } from "./helperProtocol.ts";

/**
 * What an agent may never touch on the owner's computer. Mail, messaging, password managers,
 * banking, system settings and CodeWrench itself are refused outright: client messages are
 * sent by a person, and an agent must not grant itself permissions or approve its own session.
 * Terminals are refused unless the owner ticks the box in the approval dialog for that session.
 *
 * Apps are matched by bundle id (Mac) or executable name (Windows), and also by name, so an app
 * this list misses by id is still caught by what it calls itself. Window titles catch the same
 * things open in a browser tab. This is a net under the real protection, the owner's approval of
 * named apps and the banner while it runs, not a replacement for it.
 */
export type BlockedCategory =
  | "mail"
  | "messaging"
  | "passwords"
  | "banking"
  | "system"
  | "codewrench"
  | "terminal";

export const BLOCKED_CATEGORY_LABELS: Readonly<Record<BlockedCategory, string>> = {
  mail: "email",
  messaging: "messaging",
  passwords: "password manager",
  banking: "banking or payments",
  system: "system settings and security",
  codewrench: "CodeWrench itself",
  terminal: "terminal",
};

const BLOCKED_IDS: Readonly<Record<string, BlockedCategory>> = {
  // Mail
  "com.apple.mail": "mail",
  "com.microsoft.outlook": "mail",
  "com.readdle.smartemail-mac": "mail",
  "com.superhuman.electron": "mail",
  "com.missiveapp.osx": "mail",
  "com.mimestream.mimestream": "mail",
  "org.mozilla.thunderbird": "mail",
  "com.google.gmail": "mail",
  "outlook.exe": "mail",
  "olk.exe": "mail",
  "hxoutlook.exe": "mail",
  "thunderbird.exe": "mail",
  "missive.exe": "mail",
  "mailspring.exe": "mail",
  // Messaging
  "com.apple.mobilesms": "messaging",
  "com.apple.ichat": "messaging",
  "com.apple.facetime": "messaging",
  "net.whatsapp.whatsapp": "messaging",
  "desktop.whatsapp": "messaging",
  "com.tinyspeck.slackmacgap": "messaging",
  "ru.keepcoder.telegram": "messaging",
  "org.telegram.desktop": "messaging",
  "com.hnc.discord": "messaging",
  "org.whispersystems.signal-desktop": "messaging",
  "com.facebook.archon": "messaging",
  "com.microsoft.teams": "messaging",
  "com.microsoft.teams2": "messaging",
  "whatsapp.exe": "messaging",
  "slack.exe": "messaging",
  "telegram.exe": "messaging",
  "discord.exe": "messaging",
  "signal.exe": "messaging",
  "teams.exe": "messaging",
  "ms-teams.exe": "messaging",
  "messenger.exe": "messaging",
  "phoneexperiencehost.exe": "messaging",
  // Password managers
  "com.1password.1password": "passwords",
  "com.agilebits.onepassword7": "passwords",
  "com.bitwarden.desktop": "passwords",
  "com.lastpass.lastpass": "passwords",
  "com.dashlane.dashlanephonefinal": "passwords",
  "org.keepassxc.keepassxc": "passwords",
  "com.apple.keychainaccess": "passwords",
  "com.apple.passwords": "passwords",
  "1password.exe": "passwords",
  "bitwarden.exe": "passwords",
  "keepass.exe": "passwords",
  "keepassxc.exe": "passwords",
  "lastpass.exe": "passwords",
  "dashlane.exe": "passwords",
  // System and security
  "com.apple.systempreferences": "system",
  "com.apple.settings": "system",
  "com.apple.securityagent": "system",
  "com.apple.coreautha": "system",
  "com.apple.loginwindow": "system",
  "com.apple.screensharing": "system",
  "systemsettings.exe": "system",
  "consent.exe": "system",
  "credentialuibroker.exe": "system",
  "regedit.exe": "system",
  "mmc.exe": "system",
  "taskmgr.exe": "system",
  "lockapp.exe": "system",
  // Terminals
  "com.apple.terminal": "terminal",
  "com.googlecode.iterm2": "terminal",
  "dev.warp.warp-stable": "terminal",
  "com.github.wez.wezterm": "terminal",
  "net.kovidgoyal.kitty": "terminal",
  "org.alacritty": "terminal",
  "io.alacritty": "terminal",
  "com.mitchellh.ghostty": "terminal",
  "cmd.exe": "terminal",
  "powershell.exe": "terminal",
  "pwsh.exe": "terminal",
  "windowsterminal.exe": "terminal",
  "wt.exe": "terminal",
  "conhost.exe": "terminal",
  "wsl.exe": "terminal",
  "bash.exe": "terminal",
  "mintty.exe": "terminal",
};

/** Words in an app's name that mark it, checked as whole words in lower case. */
const BLOCKED_NAME_WORDS: ReadonlyArray<readonly [string, BlockedCategory]> = [
  ["mail", "mail"],
  ["outlook", "mail"],
  ["thunderbird", "mail"],
  ["missive", "mail"],
  ["messages", "messaging"],
  ["whatsapp", "messaging"],
  ["telegram", "messaging"],
  ["signal", "messaging"],
  ["slack", "messaging"],
  ["discord", "messaging"],
  ["messenger", "messaging"],
  ["1password", "passwords"],
  ["bitwarden", "passwords"],
  ["lastpass", "passwords"],
  ["dashlane", "passwords"],
  ["keepass", "passwords"],
  ["keepassxc", "passwords"],
  ["keychain", "passwords"],
  ["passwords", "passwords"],
  ["bank", "banking"],
  ["banking", "banking"],
  ["paypal", "banking"],
  ["venmo", "banking"],
  ["wallet", "banking"],
  ["terminal", "terminal"],
  ["iterm", "terminal"],
  ["iterm2", "terminal"],
  ["powershell", "terminal"],
  ["codewrench", "codewrench"],
];

/** Words in a window title that mark the page behind it, such as a webmail tab in a browser. */
const BLOCKED_TITLE_WORDS: ReadonlyArray<readonly [string, BlockedCategory]> = [
  ["gmail", "mail"],
  ["inbox", "mail"],
  ["outlook", "mail"],
  ["missive", "mail"],
  ["superhuman", "mail"],
  ["whatsapp", "messaging"],
  ["messenger", "messaging"],
  ["slack", "messaging"],
  ["conversations", "messaging"],
  ["leadconnector", "messaging"],
  ["highlevel", "messaging"],
  ["1password", "passwords"],
  ["bitwarden", "passwords"],
  ["lastpass", "passwords"],
  ["bank", "banking"],
  ["banking", "banking"],
  ["paypal", "banking"],
  ["venmo", "banking"],
  ["checkout", "banking"],
  ["payment", "banking"],
  ["payments", "banking"],
];

const words = (text: string): ReadonlySet<string> =>
  new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .filter(Boolean),
  );

const matchWords = (
  text: string,
  list: ReadonlyArray<readonly [string, BlockedCategory]>,
): BlockedCategory | null => {
  const found = words(text);
  for (const [word, category] of list) if (found.has(word)) return category;
  return null;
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
  return BLOCKED_IDS[id] ?? matchWords(app.name, BLOCKED_NAME_WORDS);
}

export function blockedTitleCategory(title: string | null): BlockedCategory | null {
  return title === null ? null : matchWords(title, BLOCKED_TITLE_WORDS);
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
 * app must not be blocked, and its title must not name a blocked page.
 */
export function checkWindow(
  window: HelperWindowInfo,
  session: SessionApps,
  options: OwnApp = {},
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
  const titleCategory = blockedTitleCategory(window.title);
  if (titleCategory !== null) {
    return {
      ok: false,
      reason: `This ${app.name} window looks like ${BLOCKED_CATEGORY_LABELS[titleCategory]}, which agents never control.`,
    };
  }
  return { ok: true, app };
}
