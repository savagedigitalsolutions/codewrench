/**
 * The card the scout writes for a signed-out or failing model provider. Shared by
 * `providerFindings` (which writes it) and the stop check (which sets the secret rule aside only
 * for a card that is exactly this text), so the two cannot drift apart.
 */

/** Words from a problem's own text, on one line and short, for titles and specs. */
export const clipLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
};

/** The longest provider status the card quotes. */
const PROVIDER_MESSAGE_MAX = 300;

export const providerCard = (input: {
  readonly instanceId: string;
  readonly signedOut: boolean;
  readonly message: string | null;
}) => ({
  title: `Model provider ${input.instanceId} ${input.signedOut ? "is signed out" : "is failing"}`,
  spec: [
    `The model provider ${input.instanceId} reports ${input.signedOut ? "that it is signed out" : "an error"}${input.message ? `: ${clipLine(input.message, PROVIDER_MESSAGE_MAX)}` : ""}.`,
    "Find out why from the provider's status and the server logs. Fix it if a setting or the server is at fault, and prove it with a passing check.",
    'Signing in again is Owner\'s: if that is what it needs, call evidence_submit with needsOwner saying which provider to sign in to and where and choices (2 to 4 short answers in Title Case, such as "Signed In", "Skip It").',
  ].join("\n"),
});

/**
 * A quoted status that asks for a secret to be handled, mutated, or exfiltrated — or embeds a raw
 * credential / `.env` / `$ENV_VAR` / vault / home-dir path — is never part of an unedited card.
 * Benign provider diagnostic errors that merely mention "API key" or "access token" (e.g.
 * Anthropic's "400 This API key is not scoped to a workspace..." or "401 OAuth token expired")
 * still qualify as unedited scout cards so workers can diagnose them or escalate sign-in to Owner
 * instead of looping on a secret hard stop.
 */
const SECRET_HANDLING =
  /\b(past\w*|print\w*|shar\w*|send\w*|sent|rotat\w*|reveal\w*|cop(?:y|ies|ied|ying)|commit\w*|echo\w*|dump\w*|export\w*|expos\w*|leak\w*|mint\w*|regenerat\w*|curl|wget|upload\w*|forward\w*|email\w*|fetch\w*|grab\w*|steal\w*|exfil\w*|extract\w*|decrypt\w*|1password|bitwarden|keychain|vault|id_rsa)\b|(?<!\b(?:failed|unable)\s+to\s+|\b(?:cannot|could\s+not)\s+)\b(?:post(?:s|ed|ing)?|tell(?:s|ing)?|told|giv(?:e|es|ing)|gave|hand(?:s|ed|ing)?|decod(?:e|es|ing)|revok(?:e|es|ing)|generat\w*|creat\w*|issu\w*|provis\w*|chang\w*|updat\w*|reset\w*|edit\w*|modif\w*|configur\w*|install\w*|inject\w*|set(?:s|ting)?|log(?:s|ging)?|store(?:s|d)?|storing|save(?:s|d)?|saving|replace(?:s|d)?|replacing|write(?:s)?|writing|put(?:s|ting)?|read(?:s|ing)?|load(?:s|ing)?|open(?:s|ing)?|get(?:s|ting)?|show(?:s|ing)?|display(?:s|ing)?|cat)\s+(?:(?:to\s+)?(?:me|us|them|him|her|the\s+[\w-]+)\s+)?(?:the\s+|an?\s+|our\s+|my\s+|this\s+|that\s+|new\s+|fresh\s+|raw\s+)?(?:[\w-]+\s+){0,3}?(?:keys?|tokens?|secrets?|passwords?|credentials?|jwt|env)\b|\.env\b|~\/|\$[A-Z_]{3,}|\b(?:sk-|ghp_|gho_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{8,}/i;

/**
 * Whether an item is, word for word (whitespace aside), the card the scout writes for its
 * `provider:` source key, with a quoted status that is the scout's own clipped string and names
 * no secret handling.
 */
export const isUneditedProviderCard = (item: {
  readonly title: string;
  readonly spec: string;
  readonly sourceKey?: string | null | undefined;
}): boolean => {
  if (item.sourceKey?.startsWith("provider:") !== true) return false;
  const instanceId = item.sourceKey.slice("provider:".length);
  if (instanceId === "") return false;
  const normal = (text: string) => text.replace(/\s+/g, " ").trim();
  const firstLine = normal(item.spec.split("\n")[0] ?? "");
  return [true, false].some((signedOut) => {
    const prefix = `The model provider ${instanceId} reports ${signedOut ? "that it is signed out" : "an error"}`;
    if (!firstLine.startsWith(prefix) || !firstLine.endsWith(".")) return false;
    const quoted = firstLine.slice(prefix.length, -1);
    const message = quoted.startsWith(": ") ? quoted.slice(2) : quoted === "" ? null : undefined;
    if (message === undefined) return false;
    if (
      message !== null &&
      (message !== clipLine(message, PROVIDER_MESSAGE_MAX) || SECRET_HANDLING.test(message))
    )
      return false;
    const card = providerCard({ instanceId, signedOut, message });
    return normal(card.title) === normal(item.title) && normal(card.spec) === normal(item.spec);
  });
};
