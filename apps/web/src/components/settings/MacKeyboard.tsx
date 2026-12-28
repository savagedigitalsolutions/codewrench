import type { SnapShotKeyChord, VoiceKey } from "@t3tools/contracts";
import { macKeycaps } from "./MacKeyboard.logic";
import "./MacSetup.css";

const rows = [
  ["esc", ...Array.from({ length: 12 }, (_, i) => "F" + (i + 1)), "◯"],
  [..."`1234567890-=", "delete"],
  ["tab", ..."QWERTYUIOP[]\\"],
  ["caps lock", ..."ASDFGHJKL;'", "return"],
  ["shift", ..."ZXCVBNM,./", "rightShift"],
  [
    "fn",
    "control",
    "option",
    "command",
    "space",
    "rightCommand",
    "rightOption",
    "arrowleft",
    "arrowup",
    "arrowright",
  ],
];
const legends: Record<string, string> = {
  control: "⌃",
  option: "⌥",
  command: "⌘",
  rightCommand: "⌘",
  rightOption: "⌥",
  shift: "⇧",
  rightShift: "⇧",
  arrowleft: "←",
  arrowright: "→",
  arrowup: "↑",
  arrowdown: "↓",
  space: "",
};
const widths: Record<string, number> = {
  esc: 1.5,
  delete: 1.5,
  tab: 1.5,
  "caps lock": 1.75,
  return: 1.75,
  shift: 2.25,
  rightShift: 2.25,
  command: 1.25,
  rightCommand: 1.25,
  space: 5,
};

export function MacKeyboard({
  voiceKey,
  shortcut,
}: {
  voiceKey: VoiceKey;
  shortcut: SnapShotKeyChord;
}) {
  const keys = macKeycaps(voiceKey, shortcut);
  const cap = (id: string) => (
    <span
      key={id}
      data-mac-cap=""
      data-lit={keys.includes(id)}
      style={{ flexGrow: widths[id] ?? 1 }}
    >
      {legends[id] ?? id}
    </span>
  );
  return (
    <div data-mac-sky="" aria-hidden="true">
      <div data-mac-board="">
        {rows.map((row) => (
          <div key={row[0]} data-mac-row="">
            {row.map((id) =>
              id === "arrowup" ? (
                <div key={id} data-mac-arrows="">
                  {cap(id)}
                  {cap("arrowdown")}
                </div>
              ) : (
                cap(id)
              ),
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
