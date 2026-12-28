interface Chance {
  readonly token: string;
  /** JSON has no minus infinity and no NaN, so a server that means one of them sends null. */
  readonly logprob: number | null;
}
/** One written token with its chance, and the likeliest ones in its place, as llama.cpp sends it. */
export interface TokenChance extends Chance {
  readonly top_logprobs?: ReadonlyArray<Chance>;
}

/** A chance that is missing, or no number, says nothing. */
export const isReadable = (chance: Chance): chance is Chance & { readonly logprob: number } =>
  chance.logprob !== null && Number.isFinite(chance.logprob) && chance.logprob <= 0;
