// @effect-diagnostics nodeBuiltinImport:off -- Reads the orb artwork from the repository.
import * as NodeFS from "node:fs";
import { expect, it } from "vite-plus/test";
import { fasterOrb } from "./fasterOrb.ts";

const artwork = NodeFS.readFileSync(
  new URL("../../../mobile/assets/director/director-sky-compact.webp", import.meta.url),
);

function pictures(file: Buffer) {
  const times: number[] = [];
  for (let at = 12; at + 8 <= file.length;) {
    const size = file.readUInt32LE(at + 4);
    if (file.toString("latin1", at, at + 4) === "ANMF") times.push(file.readUIntLE(at + 20, 3));
    at += 8 + size + (size % 2);
  }
  return times;
}

it("plays the same orb artwork faster and changes nothing else", () => {
  const url = fasterOrb(`data:image/webp;base64,${artwork.toString("base64")}`, 2.5);
  const fast = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
  const total = (file: Buffer) => pictures(file).reduce((sum, ms) => sum + ms, 0);
  expect(url.startsWith("data:image/webp;base64,")).toBe(true);
  expect(pictures(fast)).toHaveLength(pictures(artwork).length);
  expect(total(artwork) / total(fast)).toBeCloseTo(2.5, 1);
  expect(fast.length).toBe(artwork.length);
});
