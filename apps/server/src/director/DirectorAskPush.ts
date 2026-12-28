import { ThreadId } from "@t3tools/contracts";
import {
  diffDirectorAsks,
  directorAsks,
  parseDirectorAsksSeen,
} from "@t3tools/shared/directorAsks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import { ServerConfig } from "../config.ts";
import * as DevicePush from "../push/DevicePush.ts";
import { forkParked } from "../serverActivation.ts";
import * as DirectorStore from "./DirectorStore.ts";
import { isUrgentQuestion } from "./DirectorUrgency.ts";

/**
 * Alerts the owner's phone when the Director asks something urgent (see `DirectorUrgency.ts`:
 * a client waiting, money, an outage, a provider signed out), and once for each new daily digest,
 * which lists every other open question. The keys already seen and the last digest alerted for
 * are kept in a file beside the database, so a restart neither alerts again for open questions
 * nor misses one asked while the server was down. An answered question is never alerted for.
 */
export class DirectorAskPush extends Context.Service<
  DirectorAskPush,
  {
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    /** Looks at the board once: alerts for what is new and remembers what it saw. */
    readonly check: Effect.Effect<void>;
  }
>()("t3/director/DirectorAskPush") {}

const STATE_FILE = "director-ask-push.json";
const BODY_MAX_LENGTH = 180;

interface SavedState {
  readonly seen: ReadonlyArray<string> | null;
  /** When the last digest alerted for was written; null when none was. */
  readonly digestAt: string | null;
}

const parseSaved = (text: string): SavedState => {
  const seen = parseDirectorAsksSeen(text);
  if (seen === null) return { seen: null, digestAt: null };
  try {
    const digestAt = (JSON.parse(text) as { digestAt?: unknown } | null)?.digestAt;
    return { seen, digestAt: typeof digestAt === "string" ? digestAt : null };
  } catch {
    return { seen, digestAt: null };
  }
};

const oneLine = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > BODY_MAX_LENGTH ? `${flat.slice(0, BODY_MAX_LENGTH - 1)}…` : flat;
};
/** A burst of board changes is one look. */
const CHANGE_DEBOUNCE = Duration.seconds(2);

const make = Effect.gen(function* () {
  const store = yield* DirectorStore.DirectorStore;
  const push = yield* DevicePush.DevicePush;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig;
  const filePath = path.join(stateDir, STATE_FILE);
  const lock = yield* Semaphore.make(1);

  /** Undefined until the file is read; `seen` is null when nothing was ever saved. */
  let saved: SavedState | undefined;
  const readSaved = fileSystem.readFileString(filePath).pipe(
    Effect.map(parseSaved),
    Effect.orElseSucceed((): SavedState => ({ seen: null, digestAt: null })),
  );
  const writeSaved = (state: SavedState) =>
    writeFileStringAtomically({
      filePath,
      contents: `${JSON.stringify({ version: 1, seen: state.seen, digestAt: state.digestAt })}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const check = Effect.gen(function* () {
    const board = yield* store.board;
    if (saved === undefined) saved = yield* readSaved;
    const previous = saved;
    const next = diffDirectorAsks(
      previous.seen,
      directorAsks(board),
      // Absent until the scout's first good read after a start, which is not the same as none open.
      board.waitingOnYou?.externalQuestions !== undefined,
    );
    // Every new question is seen; only urgent ones go out now, the rest wait for the digest.
    const asking = new Map(board.items.map((item) => [item.id as string, item]));
    const sourceKeys =
      next.send.length === 0
        ? new Map<string, string>()
        : yield* store.sourceKeys(next.send.map((ask) => ask.itemId));
    const externalById = new Map(
      (board.waitingOnYou?.externalQuestions ?? []).map((q) => [`externalInbox:${q.id}`, q]),
    );
    const urgent = next.send.filter((ask) => {
      const externalInbox = externalById.get(ask.itemId);
      if (externalInbox !== undefined) return externalInbox.urgent;
      const item = asking.get(ask.itemId);
      // An urgent question alerts again when it comes back after a bare "run it again".
      return (
        item !== undefined &&
        isUrgentQuestion({ ...item, sourceKey: sourceKeys.get(ask.itemId) ?? null })
      );
    });
    // The first look only takes note of a digest already written, like the questions.
    const digest = board.digest ?? null;
    const newDigest =
      digest !== null && previous.seen !== null && digest.at !== previous.digestAt ? digest : null;
    const current: SavedState = { seen: next.seen, digestAt: digest?.at ?? previous.digestAt };
    const unchanged =
      previous.seen !== null &&
      previous.digestAt === current.digestAt &&
      previous.seen.length === next.seen.length &&
      next.seen.every((key, index) => previous.seen![index] === key);
    // Saved before sending: a crash in between loses one alert instead of repeating them all.
    if (!unchanged) yield* writeSaved(current);
    saved = current;
    if (newDigest !== null) {
      const open =
        board.items.filter((item) => item.state === "needs_owner").length +
        (board.waitingOnYou?.externalQuestions?.length ?? 0);
      yield* push.sendSummary({
        title: "Director Daily Digest",
        subtitle: `${open} Open Question${open === 1 ? "" : "s"}`,
        body: oneLine(newDigest.summary),
        collapseId: "director-digest",
        threadId: null,
        event: "director_ask",
      });
    }
    yield* Effect.forEach(
      urgent,
      (ask) =>
        push.sendSummary({
          title: ask.title,
          ...(ask.subtitle === null ? {} : { subtitle: ask.subtitle }),
          body: ask.body,
          collapseId: `director-ask-${ask.itemId}`,
          threadId: ask.threadId === null ? null : ThreadId.make(ask.threadId),
          decisionKey: ask.itemId,
          topicId: ask.itemId,
          event: "director_ask",
        }),
      { discard: true },
    );
  }).pipe(
    lock.withPermits(1),
    Effect.catchCause((cause) =>
      Effect.logWarning("Director question alerts could not be checked", {
        cause: Cause.pretty(cause),
      }),
    ),
  );

  const start = forkParked(
    check.pipe(
      Effect.andThen(
        Stream.runForEach(store.changes.pipe(Stream.debounce(CHANGE_DEBOUNCE)), () => check),
      ),
    ),
  );

  return DirectorAskPush.of({ start, check });
});

export const layer = Layer.effect(DirectorAskPush, make);
