import type { SnapShotKeyChord, VoiceKey } from "@t3tools/contracts";

const namedKeys: Record<string, string> = {
  " ": "space",
  escape: "esc",
  enter: "return",
  backspace: "delete",
  "+": "=",
};

export function macKeycaps(voiceKey: VoiceKey, shortcut: SnapShotKeyChord): string[] {
  if (voiceKey === "off") return [];
  if (voiceKey !== "shortcut") return [voiceKey];
  const key = shortcut.key.toLowerCase();
  return [
    ...(shortcut.ctrlKey ? ["control"] : []),
    ...(shortcut.altKey ? ["option"] : []),
    ...(shortcut.shiftKey ? ["shift"] : []),
    ...(shortcut.modKey || shortcut.metaKey ? ["command"] : []),
    namedKeys[key] ?? (key.startsWith("arrow") || key === "tab" ? key : key.toUpperCase()),
  ];
}
