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
        const tokens = (value: string) => [
          ...value.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu),
        ];
        const before = tokens(prefix);
        const after = tokens(next);
        const sharedOpening =
          before.length > 0 &&
          after.length > 0 &&
          before
            .slice(0, Math.min(before.length, after.length))
            .every(
              (word, index) =>
                word[0].toLocaleLowerCase() === after[index]?.[0].toLocaleLowerCase(),
            );
        const previousRange = sealed.at(-1)?.range;
        const separateAudio = range && previousRange && range.start >= previousRange.end;
        if (sharedOpening && !separateAudio) {
          // Cumulative reports include speech already sealed; a delayed prefix
          // report must not erase either that speech or the current passage.
          if (after.length <= before.length) return text();
          next = next.slice(after[before.length]!.index);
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
      const insertion = range
        ? passages.findIndex((passage) => passage.range && passage.range.start >= range.end)
        : -1;
      const index = insertion < 0 ? passages.length : insertion;
      const sealed = passages.slice(0, index).filter((passage) => passage.sealed);
      const previousRange = sealed.at(-1)?.range;
      if (!range || !previousRange || range.start < previousRange.end) {
        // Without audio evidence only the current hypothesis is replaceable.
        // Strip a cumulative opening, tolerating punctuation/case corrections.
        const prefix = sealed.map((passage) => passage.text).join(" ");
        const tokens = (value: string) => [
          ...value.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu),
        ];
        const before = tokens(prefix);
        const after = tokens(next);
        if (
          before.length &&
          after.length &&
          before
            .slice(0, Math.min(before.length, after.length))
            .every((word, index) => word[0].toLowerCase() === after[index]?.[0].toLowerCase())
        ) {
          if (after.length <= before.length) {
            passages = previous;
            return text();
          }
          next = next.slice(after[before.length]!.index);
        }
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
