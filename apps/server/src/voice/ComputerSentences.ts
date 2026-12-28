import type { NothingDoneReason } from "./ComputerPlannerSend.ts";
import type * as VoiceLock from "./VoiceLock.ts";

/** What the owner hears about their computer, the same from an instant command and a planned one. */

export const NO_FRONT = "I can't see which app is in front. Open or switch to one first.";
export const MOVED = "The screen changed, so I left it alone.";
export const UNSURE = "I'm not sure that worked. Please check the screen.";
export const FAILED = "That didn't work on this computer.";

/** The length is `PIECES_SECONDS` in `whose_voice.py`. */
const TOO_LONG =
  "That was too long for me to be sure it was you. Say the command on its own, in under fifteen seconds.";
const NOT_SURE_WHO =
  "I wasn't sure that was your voice, so I left your computer alone. A longer sentence helps.";

/** Why a command was not done, when the owner can do something about it. */
export const NO_VOICE: Partial<Record<VoiceLock.WhoSaid["by"], string>> = {
  not_set_up: "I can't use your computer until I know your voice. Say learn my voice to start.",
  new_voice: "I'm still getting to know your voice. I can do that from our next call.",
  unclear: NOT_SURE_WHO,
  too_long: TOO_LONG,
};

/** What the owner hears when nothing was done. The desktop's own wording is written for agents. */
export const WHY: Partial<Record<NothingDoneReason, string>> = {
  blocked_app: "That app is off limits for me. Can you do this one yourself?",
  secure: "That looks like a password field, so I left it alone.",
  secure_field: "That looks like a password field, so I left it alone.",
  director: "The Director is using the computer right now.",
  other_agent: "Another agent is using this computer right now.",
  busy: "That computer is busy with something else right now.",
  denied: "Okay, I left it alone.",
  session_required: "Okay, I left it alone.",
  screen_changed: MOVED,
  page_changed: "The page changed while I was checking it, so I did nothing.",
  not_available: "I can't reach the controls of that computer right now.",
};
