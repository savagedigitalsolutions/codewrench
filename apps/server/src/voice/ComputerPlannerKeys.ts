/**
 * The key names the desktop can press, by the names it reads them under. They live in
 * `apps/desktop/src/hostControl`, which this package cannot import, so ComputerPlannerKeys.test.ts
 * compares the two and fails when one of them changes.
 */
export const MODIFIER_NAMES: ReadonlySet<string> = new Set(
  "shift ctrl control alt option opt cmd command super meta win windows".split(" "),
);
export const KEY_NAMES: ReadonlySet<string> = new Set(
  (
    "enter return kp_enter esc escape tab space backspace delete del " +
    "up arrowup down arrowdown left arrowleft right arrowright " +
    "home end pageup page_up prior pagedown page_down next " +
    "minus plus equal comma period slash backslash semicolon apostrophe grave bracketleft bracketright " +
    "f1 f2 f3 f4 f5 f6 f7 f8 f9 f10 f11 f12"
  ).split(" "),
);

/** "ctrl++" means ctrl and the plus key. */
const partsOf = (keys: string): ReadonlyArray<string> => {
  const combo = keys.trim().toLowerCase();
  const parts = combo.endsWith("++") ? [...combo.slice(0, -2).split("+"), "+"] : combo.split("+");
  return parts.map((part) => part.trim());
};

/**
 * Whether this is one key, with or without modifiers, that the desktop would press as written:
 * "cmd+shift+s", "Return", "ctrl++". It takes any single character too. Only plain ones pass here,
 * because a key drawn as a symbol, such as the return arrow, would get past the rules for that key.
 */
export const isKnownKeys = (keys: string): boolean => {
  const parts = partsOf(keys);
  const named = parts.filter((part) => !MODIFIER_NAMES.has(part));
  if (named.length === 0) return parts.length === 1;
  const [key = ""] = named;
  return named.length === 1 && (KEY_NAMES.has(key) || /^[!-~]$/u.test(key));
};

/**
 * Shortcuts that belong to the system and not to the app in front: search, the app switcher, Force
 * Quit, Ctrl+Alt+Delete, on a Mac Mission Control, screenshots, Lock Screen and Log Out, and on
 * Windows every one with the Windows key. The desktop refuses the same ones, and the owner's own
 * stop keys, which ComputerPlannerKeys.test.ts compares.
 */
export const isSystemKeys = (keys: string, os: "macos" | "windows"): boolean => {
  const parts = partsOf(keys);
  const has = (...names: ReadonlyArray<string>) => names.some((name) => parts.includes(name));
  const command = has("cmd", "command", "super", "meta", "win", "windows");
  const control = has("ctrl", "control");
  const alt = has("alt", "option", "opt");
  const shift = has("shift");
  if (command && (os === "windows" || parts.length === 1)) return true;
  if (has("space", "tab")) return command || alt;
  if (has("esc", "escape")) return control || alt || shift;
  if (has("f9", "f10") && alt && shift) return true;
  if (has("delete", "del") && alt && control) return true;
  if (os === "windows") return false;
  // With other modifiers these are the app's own. F3 with Command, and F11 with Shift, show the
  // desktop as the bare key does.
  const bare = !command && !control && !alt;
  if (has("f3") && !(bare && shift)) return true;
  if (has("f4") && (control || (bare && !shift))) return true;
  if (has("f11") && (control || bare)) return true;
  if (control && has("f2", "up", "down", "left", "right")) return true;
  if (control && has("arrowup", "arrowdown", "arrowleft", "arrowright")) return true;
  if (!command) return false;
  return (has("q") && (control || shift)) || (has("3", "4", "5") && shift) || (has("d") && alt);
};
