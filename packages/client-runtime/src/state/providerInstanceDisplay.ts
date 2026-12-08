/**
 * How a configured provider instance presents itself in a client: its label,
 * its accent color, its icon preset, and whether its icon carries the account
 * badge. Shared by web and mobile so both clients name and badge the same
 * instance identically.
 *
 * @module providerInstanceDisplay
 */
import { accountLabel } from "@t3tools/shared/accountMeters";
import {
  defaultInstanceIdForDriver,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_INSTANCE_ICON_IDS,
  type ProviderDriverKind,
  type ProviderInstanceIconId,
  type ServerProvider,
} from "@t3tools/contracts";

const PROVIDER_INSTANCE_ICON_ID_SET: ReadonlySet<string> = new Set(PROVIDER_INSTANCE_ICON_IDS);

/**
 * Title-case a slug: splits on `_` / `-` and camelCase boundaries, so
 * `codex_personal` becomes "Codex Personal" and `myCustomInstance` becomes
 * "My Custom Instance".
 */
function humanizeSlug(slug: string): string {
  return slug
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

/**
 * Resolve an instance's label with a tiered priority:
 *
 *   1. A snapshot `displayName` that differs from the driver's brand label —
 *      the server has explicitly named this instance, trust it.
 *   2. For non-default instances, a humanized `instanceId` — the server fell
 *      back to the driver-level label (the same for every instance of that
 *      kind), so the slug is what keeps "Codex" and "Codex Personal" apart.
 *   3. The snapshot's `displayName`, or the brand label from contracts.
 */
export function resolveProviderInstanceDisplayName(
  snapshot: Pick<ServerProvider, "instanceId" | "driver" | "displayName">,
): string {
  const trimmedSnapshotName = snapshot.displayName?.trim();
  const kindLabel = Object.hasOwn(PROVIDER_DISPLAY_NAMES, snapshot.driver)
    ? PROVIDER_DISPLAY_NAMES[snapshot.driver]!
    : humanizeSlug(snapshot.driver);
  if (trimmedSnapshotName && trimmedSnapshotName !== kindLabel) return trimmedSnapshotName;
  if (snapshot.instanceId !== defaultInstanceIdForDriver(snapshot.driver)) {
    const humanized = humanizeSlug(snapshot.instanceId);
    if (humanized.length > 0) return humanized;
  }
  return accountLabel(snapshot.instanceId, trimmedSnapshotName || kindLabel);
}

/**
 * Turn a display name into up to two initials for the badge: the first two
 * characters of a single word, or the first character of each of the first
 * two words. Strips leading wrapper punctuation like `(` so `"Local (Qwen)"`
 * yields `"LQ"` instead of `"L("`, and iterates by code point so an emoji
 * never splits into surrogates.
 */
export function providerInstanceInitials(label: string): string {
  const words = label
    .replace(/[_-]+/g, " ")
    .split(/\s+/u)
    .map((word) => word.replace(/^[([{"'.,;:]+/u, ""))
    .filter(Boolean);
  if (words.length === 0) return "";
  if (words.length === 1) return Array.from(words[0]!).slice(0, 2).join("").toUpperCase();
  return words
    .slice(0, 2)
    .map((word) => Array.from(word)[0]?.toUpperCase() ?? "")
    .join("");
}

/** Only `#rrggbb` accent colors render; anything else is treated as unset. */
export function normalizeProviderAccentColor(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return /^#[0-9a-fA-F]{6}$/u.test(trimmed) ? trimmed : undefined;
}

/** Only known built-in icon preset ids render; unknown values fall back to default. */
export function normalizeProviderInstanceIcon(
  value: string | undefined,
): ProviderInstanceIconId | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  return PROVIDER_INSTANCE_ICON_ID_SET.has(normalized)
    ? (normalized as ProviderInstanceIconId)
    : undefined;
}

function effectiveIconKey(entry: {
  readonly driverKind: ProviderDriverKind;
  readonly icon?: string | undefined;
  readonly acpRegistryAgentId?: string | undefined;
}): string {
  const normalizedIcon = normalizeProviderInstanceIcon(entry.icon);
  if (normalizedIcon) {
    // Treat explicit `"anthropic"` on a `claudeAgent` instance as the same glyph
    // as an unset default `claudeAgent` icon so sibling Claude accounts still badge.
    if (
      (entry.driverKind === "claudeAgent" && normalizedIcon === "anthropic") ||
      (entry.driverKind === "codex" && normalizedIcon === "openai") ||
      (entry.driverKind === "antigravity" && normalizedIcon === "antigravity") ||
      (entry.driverKind === "grok" && normalizedIcon === "grok")
    ) {
      return `driver:${entry.driverKind}`;
    }
    return `icon:${normalizedIcon}`;
  }
  if (entry.driverKind === "acpRegistry") {
    return `acp:${entry.acpRegistryAgentId ?? ""}`;
  }
  return `driver:${entry.driverKind}`;
}

/**
 * Whether an instance's icon carries the account badge: accent color set, or
 * several instances sharing the same visible glyph so the icon alone is
 * ambiguous. ACP agents and custom-icon instances have distinct glyphs even
 * when they share a driver. Shared by the composer trigger, the picker rail,
 * and sidebar/thread rows.
 */
export function shouldShowInstanceBadge(
  entry: {
    readonly driverKind: ProviderDriverKind;
    readonly icon?: string | undefined;
    readonly accentColor?: string | undefined;
    readonly acpRegistryAgentId?: string | undefined;
  },
  entries: Iterable<{
    readonly driverKind: ProviderDriverKind;
    readonly icon?: string | undefined;
    readonly acpRegistryAgentId?: string | undefined;
  }>,
): boolean {
  if (entry.accentColor) return true;
  if (normalizeProviderInstanceIcon(entry.icon) === "monogram") return false;
  const entryKey = effectiveIconKey(entry);
  let sharedGlyphCount = 0;
  for (const candidate of entries) {
    if (effectiveIconKey(candidate) !== entryKey) continue;
    if (++sharedGlyphCount > 1) return true;
  }
  return false;
}
