/**
 * The apps and sites no agent may touch, for the desktop, which decides on real app ids, and for the
 * planner on the server, which is only told a name. Pure data and text matching.
 *
 * A category is refused wherever it is found. An owner can only allow `terminal`, for one session.
 */
import { plainName } from "./riskyNames.ts";

export type BlockedCategory =
  | "mail"
  | "messaging"
  | "passwords"
  | "banking"
  | "system"
  | "codewrench"
  | "terminal";

type ByCategory<Entry> = ReadonlyArray<readonly [BlockedCategory, Entry]>;

const categoryByEntry = (lists: ByCategory<ReadonlyArray<string>>) =>
  new Map(lists.flatMap(([category, entries]) => entries.map((entry) => [entry, category])));

/** Bundle ids on a Mac and programs on Windows, in lower case. */
const IDS = categoryByEntry([
  [
    "mail",
    [
      "com.apple.mail",
      "com.microsoft.outlook",
      "com.readdle.smartemail-mac",
      "com.superhuman.electron",
      "com.missiveapp.osx",
      "com.mimestream.mimestream",
      "org.mozilla.thunderbird",
      "com.google.gmail",
      "outlook.exe",
      "olk.exe",
      "hxoutlook.exe",
      "thunderbird.exe",
      "missive.exe",
      "mailspring.exe",
      "com.superhuman.mail",
    ],
  ],
  [
    "messaging",
    [
      "com.apple.mobilesms",
      "com.apple.ichat",
      "com.apple.facetime",
      "net.whatsapp.whatsapp",
      "desktop.whatsapp",
      "com.tinyspeck.slackmacgap",
      "ru.keepcoder.telegram",
      "org.telegram.desktop",
      "com.hnc.discord",
      "org.whispersystems.signal-desktop",
      "com.facebook.archon",
      "com.microsoft.teams",
      "com.microsoft.teams2",
      "whatsapp.exe",
      "slack.exe",
      "telegram.exe",
      "discord.exe",
      "signal.exe",
      "teams.exe",
      "ms-teams.exe",
      "messenger.exe",
      "phoneexperiencehost.exe",
      "com.skype.skype",
      "com.viber.osx",
      "com.tencent.xinwechat",
      "skype.exe",
      "viber.exe",
      "wechat.exe",
      "weixin.exe",
    ],
  ],
  [
    "passwords",
    [
      "com.1password.1password",
      "com.agilebits.onepassword7",
      "com.bitwarden.desktop",
      "com.lastpass.lastpass",
      "com.dashlane.dashlanephonefinal",
      "org.keepassxc.keepassxc",
      "com.apple.keychainaccess",
      "com.apple.passwords",
      "1password.exe",
      "bitwarden.exe",
      "keepass.exe",
      "keepassxc.exe",
      "lastpass.exe",
      "dashlane.exe",
      "com.keepersecurity.passwordmanager",
      "com.nordsec.nordpass",
      "me.proton.pass.electron",
      "in.sinew.enpass-desktop",
      "keeperpasswordmanager.exe",
      "nordpass.exe",
      "protonpass.exe",
      "enpass.exe",
      "com.authy.authy-mac",
      "authy desktop.exe",
    ],
  ],
  // QuickBooks (32-bit too), Quicken and Schwab's trading app.
  ["banking", ["qbw.exe", "qbw32.exe", "qw.exe", "thinkorswim.exe"]],
  [
    "system",
    [
      "com.apple.systempreferences",
      "com.apple.settings",
      "com.apple.securityagent",
      "com.apple.coreautha",
      "com.apple.loginwindow",
      "com.apple.screensharing",
      "systemsettings.exe",
      "consent.exe",
      "credentialuibroker.exe",
      "regedit.exe",
      "mmc.exe",
      "taskmgr.exe",
      "lockapp.exe",
      "com.apple.diskutility",
      "com.apple.activitymonitor",
    ],
  ],
  [
    "terminal",
    [
      "com.apple.terminal",
      "com.googlecode.iterm2",
      "dev.warp.warp-stable",
      "dev.warp.warp-preview",
      "co.zeit.hyper",
      "org.tabby",
      "com.github.wez.wezterm",
      "net.kovidgoyal.kitty",
      "org.alacritty",
      "io.alacritty",
      "com.mitchellh.ghostty",
      "cmd.exe",
      "powershell.exe",
      "pwsh.exe",
      "windowsterminal.exe",
      "wt.exe",
      "conhost.exe",
      "wsl.exe",
      "bash.exe",
      "mintty.exe",
      "alacritty.exe",
      "wezterm-gui.exe",
      "wezterm.exe",
      "putty.exe",
      "kitty.exe",
      "plink.exe",
      "openconsole.exe",
      "hyper.exe",
      "tabby.exe",
      "warp.exe",
      "git-bash.exe",
      "git-cmd.exe",
      "sh.exe",
      "zsh.exe",
      "fish.exe",
      "nu.exe",
      "cmder.exe",
      "conemu.exe",
      "conemu64.exe",
      "mobaxterm.exe",
      "securecrt.exe",
      "ubuntu.exe",
      "debian.exe",
      "kali.exe",
      "com.raphaelamorim.rio",
      "com.termius-dmg.mac",
      "dev.commandline.waveterm",
      "rio.exe",
      "termius.exe",
      "wave.exe",
      "warppreview.exe",
      "warp-preview.exe",
    ],
  ],
  [
    "terminal",
    // These run scripts.
    ["com.apple.scripteditor2", "com.apple.automator", "com.apple.shortcuts"],
  ],
  [
    "terminal",
    // Editors with a terminal inside, where typing can run anything.
    [
      "com.microsoft.vscode",
      "com.microsoft.vscodeinsiders",
      "com.vscodium",
      "com.todesktop.230313mzl4w4u92",
      "com.exafunction.windsurf",
      "dev.zed.zed",
      "dev.kiro.desktop",
      "com.google.antigravity",
      "com.google.android.studio",
      "com.panic.nova",
      "com.apple.dt.xcode",
      "code.exe",
      "code - insiders.exe",
      "vscodium.exe",
      "cursor.exe",
      "windsurf.exe",
      "zed.exe",
      "kiro.exe",
      "antigravity.exe",
      "devenv.exe",
      "studio64.exe",
      "idea64.exe",
      "pycharm64.exe",
      "webstorm64.exe",
      "phpstorm64.exe",
      "clion64.exe",
      "goland64.exe",
      "rider64.exe",
      "rubymine64.exe",
      "datagrip64.exe",
      "rustrover64.exe",
    ],
  ],
]);

/** How ids start: families of one maker, and Windows' own apps, whose names change with the language. */
const ID_STARTS: ByCategory<string> = [
  ["terminal", "com.jetbrains."],
  ["banking", "com.quicken."],
  ["banking", "com.intuit.quickbooks"],
  ["system", "windows.immersivecontrolpanel"],
  ["system", "microsoft.windows.sechealthui"],
  ["system", "microsoft.sechealthui"],
  ["system", "microsoft.windows.controlpanel"],
  ["terminal", "microsoft.windowsterminal"],
  // Linux on Windows opens as a shell.
  ["terminal", "canonicalgrouplimited."],
  ["terminal", "thedebianproject."],
  ["terminal", "kalilinux."],
  ["terminal", "whitewaterfoundryltd."],
  ["mail", "microsoft.outlookforwindows"],
  ["mail", "microsoft.windowscommunicationsapps"],
  ["messaging", "msteams"],
  ["messaging", "microsoftteams"],
  ["messaging", "microsoft.skypeapp"],
  ["messaging", "microsoft.yourphone"],
];

/** Words that mark an app wherever they stand in its name. */
const NAME_WORDS = categoryByEntry([
  ["mail", "mail outlook thunderbird missive gmail airmail superhuman protonmail".split(" ")],
  [
    "messaging",
    "messages whatsapp telegram signal slack discord messenger teams facetime skype viber wechat".split(
      " ",
    ),
  ],
  [
    "passwords",
    (
      "1password bitwarden vaultwarden lastpass dashlane keepass keepassxc keychain passwords " +
      "enpass nordpass"
    ).split(" "),
  ],
  ["banking", "bank banking paypal venmo zelle wallet stripe revolut coinbase".split(" ")],
  ["terminal", "terminal iterm iterm2 powershell pwsh cmd ghostty alacritty wezterm".split(" ")],
  ["system", ["regedit"]],
  ["codewrench", ["codewrench"]],
]);
/** The same words, for rules that look for one inside other text, such as an item of a menu. */
export const BLOCKED_NAME_WORDS: ReadonlySet<string> = new Set(NAME_WORDS.keys());

/** Names that are ordinary words too, so they only count when they are the whole name. */
const WHOLE_NAMES: ByCategory<string> = [
  [
    "system",
    "system settings|system preferences|settings|control panel|registry editor|task manager|" +
      "computer management|windows security|services|local security policy|group policy editor|" +
      "directory utility|migration assistant|disk utility|screen sharing|activity monitor",
  ],
  [
    "mail",
    "spark(?: desktop|.{1,3}email app by readdle)?|mimestream|mailspring|em client|shortwave|postbox|" +
      "polymail|bluemail|betterbird|fastmail",
  ],
  [
    "messaging",
    "phone link|phone|iphone mirroring|google (?:chat|voice)|(?:go)?highlevel|leadconnector|" +
      "openphone|ringcentral|textnow",
  ],
  [
    "passwords",
    "proton pass|keeper|authy(?: desktop)?|(?:google|microsoft) authenticator|duo (?:mobile|desktop)|" +
      "okta verify|2fas(?: auth)?|ente auth|roboform|strongbox",
  ],
  // The apps of the sites below. Those with an everyday name, such as Discover and Ally, are only
  // known by their site.
  [
    "banking",
    "cash app|wise|(?:chase|citi|citibank|usaa|pnc|truist|sofi|chime|schwab|charles schwab|fidelity|" +
      "vanguard|webull|thinkorswim|kraken|binance|robinhood|wells fargo|capital one|navy federal|" +
      "american express|amex|e[* -]?trade|quickbooks|quicken|brex|betterment|wealthfront|tastytrade|" +
      "moomoo|monzo|n26|payoneer|interactive brokers|ibkr|merrill edge)" +
      "(?: (?:mobile|app|desktop|pro|online|classic|simplifi|investments|credit union))*|" +
      "fidelity trader\\+?|active trader pro|trader workstation|webull.{1,2}investing & trading|" +
      "metamask|ledger live|trezor suite|electrum|klarna|afterpay|credit karma|gusto",
  ],
  [
    "terminal",
    "command prompt|windows terminal|warp(?:preview)?|kitty|hyper|tabby|rio|wave|termius|" +
      "windowsterminal|wt|conhost|openconsole|wsl|ubuntu|debian|kali(?: linux)?|(?:ba|z|fi)?sh|nu|" +
      "nushell|mintty|putty|plink|git[ -](?:bash|cmd)|cmder|conemu(?:64)?|mobaxterm|securecrt",
  ],
];
/** Editors with a terminal inside. Other apps have a "Code" or a "Cursor" of their own in menus. */
const EDITORS =
  "(?:visual studio |vs ?)?code(?: insiders)?|code oss|visual studio(?: \\d+)?|vscodium|cursor|windsurf|" +
  "zed|kiro|antigravity|xcode|android studio|nova|intellij idea(?: (?:ce|ultimate|community edition))?|" +
  "pycharm(?: (?:ce|professional|community edition))?|webstorm|phpstorm|clion|goland|rider|rubymine|" +
  "datagrip|rustrover|fleet";

const wholeName = (names: string) =>
  new RegExp(`^(?:${names})(?:[ -](?:preview|beta|nightly|dev|stable|lts|[\\d.]+))*$`, "iu");
const WHOLE_NAME_RULES = WHOLE_NAMES.map(
  ([category, names]) => [category, wholeName(names)] as const,
);
const EDITOR_NAME = wholeName(EDITORS);
/** Phrases that mark an app wherever they stand in its name. In a menu they may be anybody's. */
const NAME_PHRASES: ByCategory<RegExp> = [
  ["passwords", /\b(?:password manager|proton pass|keeper|authenticator|authy)\b/iu],
  [
    "banking",
    /\b(?:quickbooks|quicken|robinhood|wells fargo|capital one|american express|navy federal|credit union|charles schwab|e[* -]?trade)\b/iu,
  ],
];

const wholeNameCategory = (name: string): BlockedCategory | null =>
  WHOLE_NAME_RULES.find(([, rule]) => rule.test(name))?.[0] ?? null;

/** Whether this is a blocked app's whole name, and one that other things may have in theirs. */
export const isWholeBlockedName = (name: string): boolean => wholeNameCategory(name) !== null;

/** Whether this is the whole name of an editor with a terminal inside. */
export const isEditorName = (name: string): boolean => EDITOR_NAME.test(name);

// Every word on the lists is plain ASCII, so a letter with an accent may as well end one.
const asciiWords = (text: string): ReadonlyArray<string> =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);

/** One of several, but `terminal` only when it is the only one, because an owner can allow that. */
export const strictestCategory = (
  found: ReadonlyArray<BlockedCategory | null | undefined>,
): BlockedCategory | null => {
  const categories = found.filter((category) => category !== null && category !== undefined);
  return categories.find((category) => category !== "terminal") ?? categories[0] ?? null;
};

const categoriesOfWords = (text: string, list: ReadonlyMap<string, BlockedCategory>) =>
  asciiWords(text).map((word) => list.get(word));

/** The category of a bundle id, a Windows program or a store id, or null when it is not listed. */
export function blockedCategoryOfAppId(appId: string): BlockedCategory | null {
  const id = appId.trim().toLowerCase();
  return IDS.get(id) ?? ID_STARTS.find(([, start]) => id.startsWith(start))?.[0] ?? null;
}

/**
 * The category an app falls in by what it is called: "Slack", "Warp Preview", "wt.exe",
 * "/Applications/Rio.app". Not for text that only mentions an app.
 */
export function blockedCategoryOfAppName(name: string): BlockedCategory | null {
  const file = name.trim().replace(/^.*[\\/](?=[^\\/])/u, "");
  const program = file.replace(/\.(?:app|exe)[\\/]*$/iu, "");
  // Spelled as it is, and without accents, signs and letters that only look Latin.
  const names = [program, plainName(program)];
  return strictestCategory([
    blockedCategoryOfAppId(file),
    ...[name, plainName(name)].flatMap((text) => categoriesOfWords(text, NAME_WORDS)),
    ...names.map(wholeNameCategory),
    names.some(isEditorName) ? "terminal" : null,
    ...NAME_PHRASES.map(([category, rule]) =>
      names.some((text) => rule.test(text)) ? category : null,
    ),
    // "cash.app" is written like a Mac app and is a site.
    blockedSiteCategory(file),
  ]);
}

const TITLE_WORDS = categoryByEntry([
  ["mail", "gmail inbox outlook missive superhuman".split(" ")],
  ["messaging", "whatsapp messenger slack conversations leadconnector highlevel".split(" ")],
  [
    "passwords",
    "1password bitwarden vaultwarden lastpass dashlane keepass enpass nordpass".split(" "),
  ],
  ["banking", "bank banking paypal venmo zelle checkout payment payments".split(" ")],
]);
/** The words that mark a page by its title, for rules that weigh them against its address. */
export const BLOCKED_TITLE_WORDS: ReadonlySet<string> = new Set(TITLE_WORDS.keys());
/** Sites whose names are ordinary words: only a section of a title that is all name is theirs. */
const PAYMENT_TITLE = /^(?:cash app|wise)$/iu;

/**
 * Whether a title is that of a site that moves money. In a browser one section is enough, as in
 * "Home | Wise". Any other app may have a document or a chapter called that, so there it is the whole
 * title.
 */
export const isPaymentTitle = (title: string, inBrowser: boolean): boolean =>
  (inBrowser ? title.split(/\s+[-\u2013\u2014|]\s+/u) : [title]).some((section) =>
    PAYMENT_TITLE.test(section.trim()),
  );

/** The category of a page by its title alone, such as a webmail tab in a browser. */
export const blockedTitleCategory = (
  title: string | null,
  inBrowser: boolean,
): BlockedCategory | null =>
  title === null
    ? null
    : strictestCategory([
        ...categoriesOfWords(title, TITLE_WORDS),
        isPaymentTitle(title, inBrowser) ? "banking" : null,
      ]);

/** Whole sites, matched on the domain and everything under it. */
const BLOCKED_SITES: ByCategory<ReadonlyArray<string>> = [
  [
    "mail",
    [
      "mail.google.com",
      "gmail.com",
      "outlook.com",
      "outlook.live.com",
      "outlook.office.com",
      "outlook.office365.com",
      "outlook.cloud.microsoft",
      "missiveapp.com",
      "superhuman.com",
      "fastmail.com",
      "hey.com",
      "mail.com",
      "mail.ru",
      "frontapp.com",
      "app.instantly.ai",
      "tuta.com",
      "tutanota.com",
      "protonmail.com",
      "hotmail.com",
      "ymail.com",
      "gmx.com",
      "gmx.net",
      "gmx.de",
      "gmx.co.uk",
      "web.de",
      "hushmail.com",
      "mailfence.com",
      "runbox.com",
      "posteo.de",
      "mailbox.org",
      "startmail.com",
      "rediffmail.com",
      "app.shortwave.com",
      "spikenow.com",
      "secure.helpscout.net",
    ],
  ],
  [
    "messaging",
    [
      "whatsapp.com",
      "messenger.com",
      "slack.com",
      "telegram.org",
      "discord.com",
      "signal.org",
      "teams.microsoft.com",
      "teams.live.com",
      "teams.cloud.microsoft",
      "messages.google.com",
      "chat.google.com",
      "voice.google.com",
      "gohighlevel.com",
      "leadconnectorhq.com",
      "skype.com",
      "discordapp.com",
      "hangouts.google.com",
      "web.snapchat.com",
      "viber.com",
      "wechat.com",
      "wx.qq.com",
      "line.me",
      "element.io",
      "groupme.com",
      "rocket.chat",
      "web.webex.com",
      "app.intercom.com",
      "app.openphone.com",
      "app.ringcentral.com",
      "textnow.com",
    ],
  ],
  [
    "passwords",
    [
      "1password.com",
      "1password.eu",
      "1password.ca",
      "bitwarden.com",
      "bitwarden.eu",
      "lastpass.com",
      "dashlane.com",
      "keepersecurity.com",
      "nordpass.com",
      "pass.proton.me",
      "passwords.google.com",
    ],
  ],
  [
    "banking",
    [
      "paypal.com",
      "paypal.me",
      "venmo.com",
      "cash.app",
      "zellepay.com",
      "zelle.com",
      "wise.com",
      "dashboard.stripe.com",
      "checkout.stripe.com",
      "buy.stripe.com",
      "billing.stripe.com",
      "invoice.stripe.com",
      "connect.stripe.com",
      "squareup.com",
      "pay.google.com",
      "payments.google.com",
      "wallet.google.com",
      "pay.amazon.com",
      "klarna.com",
      "affirm.com",
      "afterpay.com",
      "chase.com",
      "wellsfargo.com",
      "capitalone.com",
      "citi.com",
      "americanexpress.com",
      "discover.com",
      "pnc.com",
      "truist.com",
      "regions.com",
      "ally.com",
      "usaa.com",
      "navyfederal.org",
      "sofi.com",
      "chime.com",
      "mercury.com",
      "brex.com",
      "ramp.com",
      "relayfi.com",
      "novo.co",
      "bluevine.com",
      "schwab.com",
      "fidelity.com",
      "vanguard.com",
      "etrade.com",
      "robinhood.com",
      "coinbase.com",
      "kraken.com",
      "binance.com",
      "td.com",
      "penfed.org",
      "card.apple.com",
      "wallet.apple.com",
      "qbo.intuit.com",
      "app.gusto.com",
      "irs.gov",
      "eftps.gov",
      // Banks and cards in the United States
      "bofa.com",
      "53.com",
      "key.com",
      "huntington.com",
      "mtb.com",
      "bmoharris.com",
      "firstcitizens.com",
      "comerica.com",
      "flagstar.com",
      "popular.com",
      "bancopopular.com",
      "svb.com",
      "goldmansachs.com",
      "marcus.com",
      "morganstanley.com",
      "jpmorgan.com",
      "becu.org",
      "dcu.org",
      "golden1.com",
      "firsttechfed.com",
      "varomoney.com",
      "current.com",
      "lili.co",
      "citicards.com",
      "discovercard.com",
      "barclaycardus.com",
      "synchrony.com",
      "mysynchrony.com",
      "breadfinancial.com",
      "comenity.net",
      "creditkarma.com",
      // In Canada
      "rbc.com",
      "cibc.com",
      "nbc.ca",
      "bnc.ca",
      "desjardins.com",
      "tangerine.ca",
      "simplii.com",
      "atb.com",
      "vancity.com",
      "coastcapitalsavings.com",
      "meridiancu.ca",
      "pcfinancial.ca",
      "neofinancial.com",
      "koho.ca",
      "interac.ca",
      // In the United Kingdom
      "halifax.co.uk",
      "halifax-online.co.uk",
      "nwolb.com",
      "rbs.co.uk",
      "rbsdigital.com",
      "nationwide.co.uk",
      "tsb.co.uk",
      "firstdirect.com",
      "virginmoney.com",
      "metrobankonline.co.uk",
      // Brokerages
      "ml.com",
      "merrilledge.com",
      "tdameritrade.com",
      "interactivebrokers.com",
      "interactivebrokers.ca",
      "interactivebrokers.co.uk",
      "ibkr.com",
      "webull.com",
      "tastytrade.com",
      "tradestation.com",
      "betterment.com",
      "wealthfront.com",
      "acorns.com",
      "stash.com",
      "public.com",
      "edwardjones.com",
      "raymondjames.com",
      "troweprice.com",
      "lpl.com",
      "empower.com",
      "wealthsimple.com",
      "questrade.com",
      "hl.co.uk",
      "ajbell.co.uk",
      "ii.co.uk",
      "trading212.com",
      "freetrade.io",
      "etoro.com",
      "gemini.com",
      "crypto.com",
      "binance.us",
      "blockchain.com",
      "okx.com",
      "bybit.com",
      "kucoin.com",
      "bitstamp.net",
      // Where payments are run from
      "authorize.net",
      "braintreegateway.com",
      "adyen.com",
      "dashboard.checkout.com",
      "dashboard.razorpay.com",
      "dashboard.paystack.com",
      "dashboard.plaid.com",
      "manage.gocardless.com",
      "vendors.paddle.com",
      "clover.com",
      "payoneer.com",
      "skrill.com",
      "neteller.com",
      "bill.com",
      "meliopayments.com",
      "go.xero.com",
      "my.adp.com",
      "online.adp.com",
      "runpayroll.adp.com",
      "workforcenow.adp.com",
      "myapps.paychex.com",
      "link.com",
      "westernunion.com",
      "moneygram.com",
      "remitly.com",
      "xoom.com",
    ],
  ],
  [
    "system",
    [
      "myaccount.google.com",
      "accounts.google.com",
      "account.apple.com",
      "appleid.apple.com",
      "account.microsoft.com",
      "account.live.com",
    ],
  ],
];

/** Banks with a site of their own in many countries, whatever the ending. */
export const BANK_NAMES: ReadonlySet<string> = new Set(
  (
    "hsbc bmo barclays barclaycard santander scotiabank natwest lloydsbank revolut monzo " +
    "citibank capitalone americanexpress"
  ).split(" "),
);

/** Whether a host is this site or a part of it. Both in lower case, without a dot at the end. */
export const isUnderSite = (host: string, site: string): boolean =>
  host === site || host.endsWith(`.${site}`);

/** The category of a site that is blocked whole, by its host. */
export function blockedSiteCategory(host: string): BlockedCategory | null {
  const name = host.trim().toLowerCase().replace(/\.+$/u, "");
  return (
    BLOCKED_SITES.find(([, sites]) => sites.some((site) => isUnderSite(name, site)))?.[0] ?? null
  );
}

/**
 * Links with these stay in the browser, act on the page they are in, or show a folder, a calendar or a
 * map in an app that is not blocked.
 */
export const STAYS_IN_BROWSER: ReadonlySet<string> = new Set(
  "http https file about blob data javascript view-source ftp webcal maps".split(" "),
);

/** What a link starts instead of a page. Those of meetings, such as Zoom, are left out: they ask. */
const SCHEMES = categoryByEntry([
  [
    "mail",
    (
      "mailto message ms-outlook outlook olk googlegmail airmail readdle-spark spark-email " +
      "superhuman missive mimestream thunderbird imap pop mid"
    ).split(" "),
  ],
  [
    "messaging",
    (
      "sms smsto mms mmsto tel telprompt callto facetime facetime-audio facetime-group imessage " +
      "messages ichat aim xmpp irc ircs slack msteams ms-teams whatsapp whatsapp-consumer tg telegram " +
      "discord zoomphonecall skype skype-meetnow sip sips viber sgnl signal weixin " +
      "wechat fb-messenger ms-phone ms-chat webexteams line"
    ).split(" "),
  ],
  [
    "system",
    (
      "x-apple.systempreferences ms-settings prefs app-prefs shell windowsdefender search-ms " +
      "ms-msdt ms-appinstaller ms-quick-assist x-apple-helpviewer vnc rdp ms-rd smb afp applescript " +
      "shortcuts itms-services"
    ).split(" "),
  ],
  [
    "passwords",
    "onepassword onepassword4 bitwarden lastpass dashlane keepass keepassxc enpass otpauth keeper".split(
      " ",
    ),
  ],
  [
    "banking",
    "venmo cashapp cashme squarecash paypal coinbase revolut wise shoebox bitcoin ethereum upi".split(
      " ",
    ),
  ],
  [
    "terminal",
    (
      "ssh telnet x-man-page iterm2 warp vscode vscode-insiders vscodium cursor windsurf zed kiro " +
      "xcode jetbrains fleet"
    ).split(" "),
  ],
  ["codewrench", ["codewrench", "t3code", "t3code-dev"]],
]);

/** The category of the app that opens links like "slack:", or null when it is not a listed one. */
export function blockedCategoryOfScheme(scheme: string): BlockedCategory | null {
  const name = scheme.trim().toLowerCase().replace(/:$/u, "");
  const parts = name.split(/[+.-]/u);
  return (
    SCHEMES.get(name) ??
    // "ms-settings-bluetooth", and an app's own under a longer name: "com.slack.app".
    (name.startsWith("ms-settings-") ? "system" : null) ??
    strictestCategory(parts.map((part) => NAME_WORDS.get(part)))
  );
}
