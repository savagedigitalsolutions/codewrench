import type { VoiceTurnEndAnswer } from "@t3tools/contracts";
import { asksToStop } from "@t3tools/shared/spokenTurn";

export { asksToStop };

/** Voice this long that still can't be placed gets the benefit of the doubt. */
const UNPLACED_MS = 2_000;

/** Heard by the server as a voice other than the enrolled one, or as no voice at all. */
export const isSomeoneElse = (answer: Pick<VoiceTurnEndAnswer, "speaker">) =>
  answer.speaker === "other" || answer.speaker === "none";

/**
 * Whether someone may stop the Director while calls listen to one voice. "wait" means ask again
 * when more was said. Without an answer about the voice there is no lock, and anyone may.
 */
export function mayCutIn(
  answer: VoiceTurnEndAnswer | null | undefined,
  heard: {
    /** How much voice there has been. */
    readonly ms: number;
    /** Someone else was already recognized in it. */
    readonly someoneElse: boolean;
  },
): "yes" | "no" | "wait" {
  if (!answer) return "yes";
  // Silence is harmless whoever asked for it.
  if (answer.stop || asksToStop(answer.text)) return "yes";
  if (isSomeoneElse(answer)) return "no";
  if (answer.speaker === "owner") return answer.clear === false ? "wait" : "yes";
  if (answer.speaker === "unsure")
    return heard.ms >= UNPLACED_MS && !heard.someoneElse ? "yes" : "wait";
  return "yes";
}
