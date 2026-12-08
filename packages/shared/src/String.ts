export function truncate(text: string, maxLength = 50): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }

  return `${trimmed.slice(0, maxLength)}...`;
}

/**
 * Fits `text` in `maxLength` characters, "…" included, cutting at the last space when one falls
 * in the back half so a word is not split; a single long word is cut where it must be.
 */
export function truncateAtWord(text: string, maxLength: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) return trimmed;
  let room = trimmed.slice(0, Math.max(0, maxLength - 1));
  // Never leave half of an emoji or other surrogate pair behind.
  if (/[\uD800-\uDBFF]$/u.test(room)) room = room.slice(0, -1);
  const space = room.search(/\s\S*$/u);
  const cut = space >= room.length / 2 ? room.slice(0, space) : room;
  return `${cut.trimEnd()}…`;
}
