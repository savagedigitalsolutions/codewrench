import type { TranscriptEvent } from "./nativeSpeechProtocol.ts";

/** Legacy helpers use audio positions and pauses to distinguish revisions from new utterances. */
export interface SpeechRange {
  readonly start: number;
  readonly end: number;
}

export function createTranscriptAccumulator() {
  let passages: { text: string; range: SpeechRange | undefined; sealed: boolean }[] = [];
  const text = () => passages.map((passage) => passage.text).join(" ");
  return {
    update: (reported: string, range?: SpeechRange): string => {
      let next = reported.trim();
      if (!next) return text();
      const sealed = passages.filter((passage) => passage.sealed);
      if (sealed.length) {
        // Apple's partial timing can be zero/missing after a pause. A pause
        // seals earlier speech independently of those provisional timestamps.
        const prefix = sealed.map((passage) => passage.text).join(" ");
        const previousRange = sealed.at(-1)?.range;
        if (!range || !previousRange || range.start < previousRange.end) {
          const suffix = afterSealedOpening(prefix, next);
          if (suffix === "") return text();
          if (suffix !== null) next = suffix;
        }
      }
      if (range) {
        // Keep only speech wholly before this result. A cumulative final can
        // reach back across earlier passages and replaces those passages once.
        passages = passages.filter(
          (passage) =>
            passage.sealed ||
            (passage.range !== undefined &&
              passage.range.start < range.start &&
              passage.range.end <= range.start + 0.05),
        );
      } else {
        // Missing/provisional timing is not evidence of a new utterance.
        // Replace the current hypothesis rather than guessing from word count.
        if (!passages.at(-1)?.sealed) passages.pop();
      }
      passages.push({ text: next, range, sealed: false });
      return text();
    },
    text,
    pause: () => {
      passages.forEach((passage) => {
        passage.sealed = true;
      });
    },
    reset: () => {
      passages = [];
    },
  };
}

function afterSealedOpening(prefix: string, next: string): string | null {
  if (!prefix) return null;
  const tokens = (value: string) => [...value.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)];
  const before = tokens(prefix).map((word) => word[0].toLowerCase());
  const after = tokens(next);
  if (!before.length || !after.length) return null;
  // A preview may start partway through what we already kept. Match only
  // against the end of sealed speech, never remove repeats inside a preview.
  // Require three words for a rolling match so ordinary joins like "very
  // very" survive. A full opening can be shorter, including a delayed prefix.
  const words = after.map((word) => word[0].toLowerCase());
  const matches = (offset: number, count: number) => {
    for (let i = 0; i < count; i++) {
      if (before[offset + i] !== words[i]) return false;
    }
    return true;
  };
  const limit = Math.min(before.length, words.length);
  const tail = (count: number) => (count === words.length ? "" : next.slice(after[count]!.index));
  if (matches(0, limit)) return tail(limit);
  for (let count = limit; count >= 3; count--) {
    if (matches(before.length - count, count)) return tail(count);
  }
  return null;
}

/** One recognition request may contain several utterances with request-relative audio ranges. */
export function createUtteranceAccumulator() {
  let passages: { text: string; range?: SpeechRange; sealed: boolean }[] = [];
  const text = () => passages.map((passage) => passage.text).join(" ");
  return {
    text,
    pause() {
      passages.forEach((passage) => {
        passage.sealed = true;
      });
    },
    update(reported: string, range?: SpeechRange): string {
      let next = reported.trim();
      if (!next) return text();
      const previous = passages;
      // A cumulative preview can span the pause. Keep the earlier boundary
      // even if the reported start drifts, so a later tail-only result
      // cannot replace the entire recording.
      const committed = passages.filter((passage) => passage.sealed);
      const last = committed.at(-1);
      // Apple can omit timing for one preview and restore it on the next.
      // Use the last known audio boundary but match all sealed words once.
      const boundary = committed.findLast((passage) => passage.range)?.range?.end;
      let matchedOpening = false;
      if (range && boundary !== undefined && range.start < boundary && range.end > boundary) {
        const suffix = afterSealedOpening(committed.map((passage) => passage.text).join(" "), next);
        if (suffix === "") return text();
        if (suffix !== null) {
          matchedOpening = true;
          // Apple may remove provisional sentence punctuation when continuing.
          const opening = next.slice(0, next.length - suffix.length).trimEnd();
          if (last && !/[.!?]$/u.test(opening)) {
            last.text = last.text.replace(/[.!?]$/u, "");
          }
          next = suffix;
        }
        // A reset to zero can describe just the new words. An extended
        // end time alone is not permission to replace the sealed opening.
        if (suffix !== null || range.start === 0) {
          range = { start: boundary, end: range.end };
        }
      }
      if (range) {
        // Active speech remains revisable despite timing drift. Sealed speech
        // needs full audio coverage: a partial overlap cannot safely splice words.
        if (
          passages.some(
            (passage) =>
              passage.sealed &&
              passage.range &&
              range.start < passage.range.end &&
              range.end > passage.range.start &&
              (range.start > passage.range.start || range.end < passage.range.end),
          )
        )
          return text();
        passages = passages.flatMap((passage) => {
          if (!passage.range) return passage.sealed ? [passage] : [];
          if (passage.range.end <= range.start) return [{ ...passage, sealed: true }];
          // A delayed prefix must not erase passages later in the audio stream.
          if (passage.range.start >= range.end) return [passage];
          return [];
        });
      }
      const end = range?.end;
      const insertion =
        end !== undefined
          ? passages.findIndex((passage) => passage.range && passage.range.start >= end)
          : -1;
      const index = insertion < 0 ? passages.length : insertion;
      const sealed = passages.slice(0, index).filter((passage) => passage.sealed);
      const previousRange = sealed.at(-1)?.range;
      if (!matchedOpening && (!range || !previousRange || range.start < previousRange.end)) {
        // Without audio evidence only the current hypothesis is replaceable.
        // Strip a cumulative opening, tolerating punctuation/case corrections.
        const suffix = afterSealedOpening(sealed.map((passage) => passage.text).join(" "), next);
        if (suffix === "") {
          passages = previous;
          return text();
        }
        if (suffix !== null) next = suffix;
      }
      if (!range) passages = sealed;
      passages.splice(range ? index : passages.length, 0, {
        text: next,
        ...(range ? { range } : {}),
        sealed:
          index < passages.length ||
          (range !== undefined &&
            previous.some((passage) => passage.sealed && passage.range?.end === range.end)),
      });
      return text();
    },
  };
}

/** Revisions belong to a request; audio ranges identify utterances inside it. */
export function createSegmentAccumulator() {
  let sessionId: string | null = null;
  let activeId: string | null = null;
  const segments = new Map<
    string,
    {
      last?: TranscriptEvent;
      revision: number;
      final: boolean;
      transcript: ReturnType<typeof createUtteranceAccumulator>;
    }
  >();
  const text = () =>
    [...segments.values()]
      .map((segment) => segment.transcript.text())
      .filter(Boolean)
      .join(" ");
  return {
    update(event: TranscriptEvent): string {
      sessionId ??= event.sessionId;
      if (event.sessionId !== sessionId) return text();
      let segment = segments.get(event.segmentId);
      if (segment && (segment.final || segment.revision >= event.revision)) return text();
      if (!segment) {
        // A new request retires the old callback even if its final was lost.
        const previous = activeId === null ? undefined : segments.get(activeId);
        if (previous) previous.final = true;
        activeId = event.segmentId;
        segment = { revision: -1, final: false, transcript: createUtteranceAccumulator() };
        segments.set(event.segmentId, segment);
      }
      segment.revision = event.revision;
      segment.final = event.final;
      const range =
        event.startMs !== undefined &&
        event.endMs !== undefined &&
        Number.isFinite(event.startMs) &&
        Number.isFinite(event.endMs) &&
        event.startMs >= 0 &&
        event.endMs > event.startMs
          ? { start: event.startMs, end: event.endMs }
          : undefined;
      const last = segment.last;
      if (
        !last ||
        last.text !== event.text ||
        last.startMs !== event.startMs ||
        last.endMs !== event.endMs
      ) {
        segment.transcript.update(event.text, range);
      }
      segment.last = event;
      return text();
    },
    text,
    pause() {
      if (activeId !== null) segments.get(activeId)?.transcript.pause();
    },
    reset() {
      sessionId = null;
      activeId = null;
      segments.clear();
    },
  };
}
