/**
 * The current model generation, kept in one place so the composer's short menu, the Auto
 * forecast and anything else that says "current" agree. Update this list when a new
 * generation ships; every other model stays reachable under "More Models".
 *
 * @module modelGeneration
 */

/** Slugs as the provider catalogs report them, in menu order. */
const CURRENT_GENERATION_MODELS: ReadonlyArray<string> = [
  "claude-fable-5-2",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.3-astra",
];

const CURRENT = new Set(CURRENT_GENERATION_MODELS);

export function isCurrentGenerationModel(slug: string): boolean {
  return CURRENT.has(slug.trim().toLowerCase());
}

/**
 * Whether a model belongs under "More Models" in this instance's list. Only instances that
 * offer at least one current-generation model are shortened: a local or OpenRouter list with
 * none of them keeps every model in view.
 */
export function isOlderGenerationModel(
  slug: string,
  instanceSlugs: ReadonlyArray<string>,
): boolean {
  if (isCurrentGenerationModel(slug)) return false;
  return instanceSlugs.some(isCurrentGenerationModel);
}
