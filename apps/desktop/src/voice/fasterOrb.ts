/**
 * The same animated WebP, played faster by shortening how long each picture stays up. This keeps
 * one copy of the artwork in the floating window instead of two.
 */
export function fasterOrb(dataUrl: string, times: number): string {
  const comma = dataUrl.indexOf(",");
  const bytes = Uint8Array.from(atob(dataUrl.slice(comma + 1)), (char) => char.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  // A WebP is a 12-byte header, then chunks: a 4-letter name, a length and padded content.
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = view.getUint32(at + 4, true);
    if (String.fromCharCode(...bytes.subarray(at, at + 4)) === "ANMF" && at + 23 <= bytes.length) {
      // How long this picture stays, in milliseconds: 3 bytes, 12 into the chunk's content.
      const shown = view.getUint16(at + 20, true) + ((bytes[at + 22] ?? 0) << 16);
      const next = Math.max(20, Math.round(shown / times));
      view.setUint16(at + 20, next & 0xffff, true);
      bytes[at + 22] = next >> 16;
    }
    at += 8 + size + (size % 2);
  }
  let binary = "";
  for (let at = 0; at < bytes.length; at += 8192)
    binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return dataUrl.slice(0, comma + 1) + btoa(binary);
}
