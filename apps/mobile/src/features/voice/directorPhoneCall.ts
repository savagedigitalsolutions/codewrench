import { clipMs, type PhoneSpeech } from "./directorReply";
import { directorSpeechBridge, type DirectorSpeechModule } from "./directorStream";

/** Longest that playback may run past the length of its audio, such as during a change of route. */
const PLAYBACK_GRACE_MS = 10_000;

type PhoneModule = DirectorSpeechModule &
  Required<
    Pick<
      DirectorSpeechModule,
      | "beginCall"
      | "endCall"
      | "setCallMuted"
      | "answerPing"
      | "queueAudio"
      | "endAudio"
      | "stopAudio"
    >
  >;

export type PhoneCall = Extract<Awaited<ReturnType<typeof openPhoneCall>>, { id: string }>;

function phoneModule(): PhoneModule | null {
  const bridge = directorSpeechBridge();
  return typeof bridge?.beginCall === "function" ? (bridge as PhoneModule) : null;
}

const refuse = (reason: string): { readonly refused: string } => ({ refused: reason });

/** Older builds have no phone calls, and neither does Android. */
export const hasPhoneCalls = () => phoneModule() !== null;

/**
 * Starts a Director call that iOS treats as an ordinary phone call: it goes on with the screen
 * locked, and can be muted or hung up from there. Nothing that happens on the call screen, a
 * headset or in the car is ever an answer to the Director; it only changes what is reported here.
 */
export async function openPhoneCall(input: {
  readonly id: string;
  /** Gives the call up while iOS is still connecting it. */
  readonly signal: AbortSignal;
  /** Muted, unmuted, or the audio was taken by or returned from another call. */
  readonly onChange: () => void;
  /** Ended anywhere but in this app. The microphone is already closed. */
  readonly onEnded: (by: string) => void;
}) {
  const { id, signal: starting } = input;
  const bridge = phoneModule();
  if (!bridge) return refuse("unsupported");
  if (starting.aborted) return refuse("app");
  let state: "starting" | "open" | "over" = "starting";
  let muted = false;
  let audible = true;
  let endedBy = "";
  let count = 0;
  let playingUntil = 0;
  const utterances = new Map<string, (state: "started" | "ended" | "cut") => void>();

  const close = () => {
    state = "over";
    subscription.remove();
    for (const settle of utterances.values()) settle("cut");
  };
  /** Everything queued stops at once in the app, so none of it can count as played. */
  const silence = () => {
    playingUntil = 0;
    void bridge.stopAudio(id, [...utterances.keys()]).catch(() => {});
    for (const settle of utterances.values()) settle("cut");
  };
  const subscription = bridge.addListener("onCall", (event) => {
    if (state === "over") return;
    if (event.type === "playback") {
      utterances.get(event.utterance)?.(
        event.state === "started" || event.state === "ended" ? event.state : "cut",
      );
      return;
    }
    if (event.id !== id) return;
    if (event.type === "ping") {
      void bridge.answerPing(id).catch(() => {});
      return;
    }
    if (event.type === "ended") {
      const started = state === "open";
      endedBy = event.by;
      close();
      if (started) input.onEnded(event.by);
      return;
    }
    if (event.type === "muted") muted = event.muted;
    else audible = event.on;
    if (state === "open") input.onChange();
  });

  const givenUp = new Promise<{ started: false; reason: string }>((resolve) => {
    starting.addEventListener("abort", () => {
      if (state !== "starting") return;
      void bridge.endCall(id).catch(() => {});
      resolve({ started: false, reason: "app" });
    });
  });
  const answer = await Promise.race([
    givenUp,
    bridge.beginCall(id).catch(() => ({ started: false, reason: "closed" })),
  ]);
  // The listener can have closed the call while it was starting.
  if (!answer.started || (state as string) === "over") {
    close();
    return refuse(endedBy || (answer.reason ?? "closed"));
  }
  state = "open";

  return {
    id,
    get muted() {
      return muted;
    },
    /** False while another call or Siri has the audio. */
    get audible() {
      return audible && state === "open";
    },
    /** The microphone may be used for a turn. */
    get listening() {
      return audible && !muted && state === "open";
    },
    setMuted(next: boolean) {
      if (state === "open") void bridge.setCallMuted(id, next).catch(() => {});
    },
    /** Closes the microphone. Safe to call more than once. */
    end() {
      if (state === "over") return;
      close();
      void bridge.endCall(id).catch(() => {});
    },
    /** Silences everything queued. */
    silence() {
      if (state === "open") silence();
    },
    speak(signal: AbortSignal, onStart?: () => void): PhoneSpeech {
      const utterance = `${id}:${(count += 1)}`;
      const queued: Promise<void>[] = [];
      let whole = true;
      let over = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let report = (_ended: boolean) => {};
      const ended = new Promise<boolean>((resolve) => {
        report = resolve;
      });
      const finish = (complete: boolean) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        utterances.delete(utterance);
        signal.removeEventListener("abort", stop);
        report(complete);
      };
      const stop = () => {
        if (!over) silence();
      };
      if (state !== "open" || signal.aborted) finish(false);
      else {
        signal.addEventListener("abort", stop);
        utterances.set(utterance, (next) => {
          if (next === "started") onStart?.();
          else finish(next === "ended" && whole);
        });
      }
      return {
        add(audioBase64, sampleRate) {
          if (over) return;
          const now = Date.now();
          playingUntil = Math.max(playingUntil, now) + clipMs(audioBase64, sampleRate);
          queued.push(
            bridge.queueAudio(id, utterance, audioBase64, sampleRate).then(
              (accepted) => {
                whole &&= accepted;
              },
              () => {
                whole = false;
              },
            ),
          );
        },
        async done() {
          await Promise.all(queued);
          if (!over) {
            // A stuck player must not hold up the call, and never counts as heard.
            timer = setTimeout(stop, Math.max(0, playingUntil - Date.now()) + PLAYBACK_GRACE_MS);
            void bridge.endAudio(id, utterance).catch(stop);
          }
          return ended;
        },
      };
    },
  };
}
