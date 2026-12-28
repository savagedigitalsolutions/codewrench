import { directedConfirmation } from "@t3tools/shared/spokenTurn";

// A Director call has one server-side conversation, including pending
// confirmations. Only the latest reply may take focus or start playback.
export function createDirectorReplies<T>(
  active: () => boolean,
  /** `id` names the turn, the same one each time it is sent. */
  request: (speech: string, id: string, tapped?: string) => Promise<T>,
  present: (id: string, result: T, current: boolean, readBack: () => void) => void,
) {
  let canConfirm = false;
  let latest = 0;
  let outstanding = 0;
  let tail = Promise.resolve();
  return {
    // An interrupted request can still create a confirmation on the server.
    get busy() {
      return outstanding > 0;
    },
    interrupt() {
      latest++;
    },
    /**
     * `tapped` is the token of the question whose whole text is on screen, when its button answers.
     * That is enough to have read it, and the server refuses the token of any other question.
     */
    send(id: string, speech: string, tapped?: string) {
      // Decide before queuing. By dispatch time the server may have created
      // a proposal that this speaker could not have heard yet.
      // A suffix can look like a standalone confirmation. An empty turn
      // clears the server proposal without forwarding a partial request.
      const text = speech.length <= 4000 ? speech : "";
      const confirmation = directedConfirmation.test(text.trim());
      const repeat = confirmation && tapped === undefined && (!canConfirm || outstanding > 0);
      canConfirm = false;
      const turn = ++latest;
      outstanding++;
      const next = tail.then(async () => {
        try {
          if (!active()) return;
          const withdrawn = confirmation && turn !== latest;
          const said = withdrawn ? "" : repeat ? "repeat that" : text;
          const result = await (tapped === undefined || withdrawn
            ? request(said, id)
            : request(said, id, tapped));
          if (active()) {
            present(id, result, turn === latest, () => {
              if (active() && turn === latest) canConfirm = true;
            });
          }
        } finally {
          outstanding--;
        }
      });
      // A failed request must not poison the rest of the conversation.
      tail = next.catch(() => {});
      return next;
    },
  };
}
