import { DirectorBoardError, DirectorWaitingExternalQuestion } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ProcessRunner } from "../processRunner.ts";

const ExternalListPayload = Schema.fromJsonString(
  Schema.Struct({
    questions: Schema.Array(DirectorWaitingExternalQuestion),
  }),
);
const decodeExternalList = Schema.decodeUnknownOption(ExternalListPayload);

const ExternalAnswerRequest = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    answer: Schema.String,
    // Sent only as `true`. When it is absent the portal keeps the answer for future clients unless
    // the answer itself says it is for this client only; an explicit `false` would override that.
    thisClientOnly: Schema.optional(Schema.Literal(true)),
    noReplyNeeded: Schema.optional(Schema.Boolean),
    reason: Schema.optional(Schema.String),
  }),
);
const encodeExternalAnswerRequest = Schema.encodeSync(ExternalAnswerRequest);

const ExternalAnswerResponse = Schema.fromJsonString(
  Schema.Struct({
    // The portal's error bodies are `{ error, detail }` with no `ok`; the bridge exits 1 with them.
    ok: Schema.optional(Schema.Boolean),
    error: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
    noReplyNeeded: Schema.optional(Schema.Boolean),
    // The shared answer the portal kept for future clients: an id, null when it kept none, absent
    // from a portal that does not say.
    sharedAnswerId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeExternalAnswer = Schema.decodeUnknownOption(ExternalAnswerResponse);

/** Path to the local executable bridge that reads and answers Team Inbox questions. */
function resolveExternalBridgePath(path: Path.Path, baseDir: string): string {
  const explicit = process.env.CODEWRENCH_EXTERNAL_INBOX_BRIDGE?.trim();
  if (explicit) return explicit;
  const probesDir =
    process.env.CODEWRENCH_DIRECTOR_PROBES?.trim() || path.join(baseDir, "director-probes");
  return path.join(probesDir, "external-inbox-questions");
}

const isExecutableFile = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.stat(filePath).pipe(
    Effect.option,
    Effect.map(
      (info) =>
        Option.isSome(info) && info.value.type === "File" && (info.value.mode & 0o111) !== 0,
    ),
  );

/** Lists open Team Inbox questions from Team Inbox via the local bridge. Returns [] when unconfigured. */
export const listExternalQuestions = (input: {
  readonly runner: ProcessRunner["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly baseDir: string;
}): Effect.Effect<ReadonlyArray<DirectorWaitingExternalQuestion>, string> =>
  Effect.gen(function* () {
    const bridgePath = resolveExternalBridgePath(input.path, input.baseDir);
    if (!(yield* isExecutableFile(input.fs, bridgePath))) return [];
    const output = yield* input.runner
      .run({
        command: bridgePath,
        args: ["list"],
        cwd: input.path.dirname(bridgePath),
        timeout: "30 seconds",
        maxOutputBytes: 512 * 1024,
        outputMode: "truncate",
      })
      .pipe(Effect.option);
    if (Option.isNone(output)) {
      return yield* Effect.fail("Could not run Team Inbox questions bridge.");
    }
    if (output.value.timedOut) {
      return yield* Effect.fail("Team Inbox questions bridge timed out.");
    }
    if (output.value.code !== 0) {
      return yield* Effect.fail(
        `Team Inbox questions bridge exited ${output.value.code ?? "without a code"}.`,
      );
    }
    const decoded = decodeExternalList(output.value.stdout.trim());
    if (Option.isNone(decoded)) {
      return yield* Effect.fail("Team Inbox questions bridge returned invalid JSON.");
    }
    return decoded.value.questions;
  });

/** What Team Inbox said about a saved answer. */
export interface ExternalAnswerOutcome {
  /** True when the portal kept the answer for future clients, false when not, null when unknown. */
  readonly sharedAnswerSaved: boolean | null;
}

/** A bridge failure with the portal's own error code (`already_answered`, ...) when it sent one. */
interface ExternalBridgeFailure {
  readonly error: DirectorBoardError;
  readonly portalError: string | null;
}

/**
 * Portal refusals that do not leave a folded sibling open by mistake: `already_answered` (409) means
 * it is closed already, `lane_not_supported` (400) means the portal will not close that lane as No
 * Reply Needed (a nurture or post-call question), which the person handles in the portal.
 */
const SIBLING_REFUSALS_NOT_FAILURES = new Set(["already_answered", "lane_not_supported"]);

/**
 * Sends the owner's answer for a Team Inbox question back to Team Inbox via the local bridge.
 *
 * An answer goes to the shown question only: the portal closes the other open questions on the same
 * conversation itself. A dismissal also closes `siblingQuestionIds`, one by one, because the portal
 * only closes duplicates of the same client message. The caller passes siblings only for a card
 * that was already replied to after its newest question (see `externalDismissSiblingIds`).
 */
export const answerExternalQuestion = (input: {
  readonly runner: ProcessRunner["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly baseDir: string;
  readonly questionId: string;
  readonly answer: string;
  readonly thisClientOnly: boolean;
  readonly noReplyNeeded?: boolean;
  readonly siblingQuestionIds?: ReadonlyArray<string>;
}): Effect.Effect<ExternalAnswerOutcome, DirectorBoardError> =>
  Effect.gen(function* () {
    if (input.noReplyNeeded !== true && input.answer.trim().length === 0) {
      return yield* Effect.fail(
        new DirectorBoardError({
          reason: "invalid_state",
          detail: "Enter an answer before sending, or choose No Reply Needed.",
        }),
      );
    }
    const dismissing = input.noReplyNeeded === true;
    const dismissNote = dismissing ? input.answer.trim().slice(0, 200) : "";
    const bridgePath = resolveExternalBridgePath(input.path, input.baseDir);
    if (!(yield* isExecutableFile(input.fs, bridgePath))) {
      return yield* Effect.fail(
        new DirectorBoardError({
          reason: "not_found",
          detail: "Team Inbox questions bridge is not configured on this host.",
        }),
      );
    }
    const send = (questionId: string) =>
      runBridgeAnswer({
        runner: input.runner,
        bridgePath,
        cwd: input.path.dirname(bridgePath),
        dismissing,
        request: encodeExternalAnswerRequest({
          id: questionId,
          // A dismissal never carries an answer: a portal that does not know `noReplyNeeded` would
          // save a typed note as the owner's answer and have Team Inbox draft a client reply from it. With
          // an empty answer that portal refuses the request instead. The note travels as `reason`.
          answer: dismissing ? "" : input.answer,
          ...(dismissing || input.thisClientOnly ? { thisClientOnly: true as const } : {}),
          ...(dismissing ? { noReplyNeeded: true } : {}),
          ...(dismissing && dismissNote.length > 0 ? { reason: dismissNote } : {}),
        }),
      });
    const outcome = yield* send(input.questionId).pipe(Effect.mapError((failure) => failure.error));
    if (!dismissing) return outcome;
    const siblings = Array.from(new Set(input.siblingQuestionIds ?? [])).filter(
      (id) => id !== input.questionId,
    );
    let failedSiblings = 0;
    for (const siblingId of siblings) {
      const sent = yield* Effect.result(send(siblingId));
      if (Result.isSuccess(sent)) continue;
      const { portalError, error } = sent.failure;
      if (portalError !== null && SIBLING_REFUSALS_NOT_FAILURES.has(portalError)) {
        if (portalError !== "already_answered") {
          yield* Effect.logWarning(
            "Left a folded Team Inbox question open: the portal will not close it",
            {
              questionId: input.questionId,
              siblingId,
              portalError,
              detail: error.detail,
            },
          );
        }
        continue;
      }
      failedSiblings += 1;
    }
    if (failedSiblings > 0) {
      return yield* Effect.fail(
        new DirectorBoardError({
          reason: "storage",
          detail: `Closed this question, but ${failedSiblings} earlier ${
            failedSiblings === 1 ? "question" : "questions"
          } on the same conversation could not be closed. Try again, or open the conversation in the portal.`,
        }),
      );
    }
    return outcome;
  });

/**
 * The `external_inbox.answer` Director command: sends it to the portal and, for a dismissal, closes the
 * folded siblings the server's own snapshot allows (`siblingsFor`). A client never says which.
 */
export const runExternalAnswerCommand = (input: {
  readonly runner: ProcessRunner["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly baseDir: string;
  readonly command: {
    readonly questionId: string;
    readonly answer: string;
    readonly thisClientOnly?: boolean | undefined;
    readonly noReplyNeeded?: boolean | undefined;
  };
  readonly siblingsFor: (questionId: string) => Effect.Effect<ReadonlyArray<string>>;
}): Effect.Effect<ExternalAnswerOutcome, DirectorBoardError> =>
  Effect.gen(function* () {
    const { command } = input;
    const noReplyNeeded = command.noReplyNeeded === true;
    const siblingQuestionIds = noReplyNeeded ? yield* input.siblingsFor(command.questionId) : [];
    return yield* answerExternalQuestion({
      runner: input.runner,
      fs: input.fs,
      path: input.path,
      baseDir: input.baseDir,
      questionId: command.questionId,
      answer: command.answer,
      thisClientOnly: command.thisClientOnly === true,
      noReplyNeeded,
      siblingQuestionIds,
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Failed to save Team Inbox question answer", {
          questionId: command.questionId,
          noReplyNeeded,
          reason: error.reason,
          detail: error.detail,
        }),
      ),
    );
  });

const runBridgeAnswer = (input: {
  readonly runner: ProcessRunner["Service"];
  readonly bridgePath: string;
  readonly cwd: string;
  readonly dismissing: boolean;
  readonly request: string;
}): Effect.Effect<ExternalAnswerOutcome, ExternalBridgeFailure> =>
  Effect.gen(function* () {
    const fail = (detail: string, portalError: string | null = null) =>
      Effect.fail<ExternalBridgeFailure>({
        error: new DirectorBoardError({ reason: "storage", detail }),
        portalError,
      });
    const output = yield* input.runner
      .run({
        command: input.bridgePath,
        args: ["answer"],
        cwd: input.cwd,
        stdin: input.request,
        timeout: "30 seconds",
        maxOutputBytes: 64 * 1024,
        outputMode: "truncate",
      })
      .pipe(Effect.option);
    if (Option.isNone(output)) {
      return yield* fail("Could not reach Team Inbox to save Team Inbox's answer.");
    }
    if (output.value.timedOut) {
      return yield* fail("Timed out waiting for Team Inbox to save Team Inbox's answer.");
    }
    const decoded = decodeExternalAnswer(output.value.stdout.trim());
    if (output.value.code !== 0 || (Option.isSome(decoded) && decoded.value.ok === false)) {
      const detail =
        (Option.isSome(decoded) ? (decoded.value.detail ?? decoded.value.error) : null) ??
        output.value.stderr.trim() ??
        `Team Inbox questions bridge exited ${output.value.code ?? "without a code"}.`;
      const portalError = Option.isSome(decoded) ? (decoded.value.error ?? null) : null;
      return yield* fail(detail.slice(0, 400), portalError);
    }
    // Only a portal that confirms the dismissal has closed the question without a reply.
    if (input.dismissing && !(Option.isSome(decoded) && decoded.value.noReplyNeeded === true)) {
      return yield* fail(
        "Team Inbox did not confirm that the question was closed. Nothing was changed; open the conversation in the portal instead.",
      );
    }
    const sharedAnswerId = Option.isSome(decoded) ? decoded.value.sharedAnswerId : undefined;
    return {
      sharedAnswerSaved:
        sharedAnswerId === undefined
          ? null
          : typeof sharedAnswerId === "string" && sharedAnswerId !== "",
    };
  });
