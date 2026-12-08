import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";

import type { ProcessRunInput, ProcessRunOutput, ProcessRunner } from "../processRunner.ts";
import {
  answerExternalQuestion,
  listExternalQuestions,
  runExternalAnswerCommand,
} from "./ExternalInboxBridge.ts";

const JsonUnknown = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(JsonUnknown);
const decodeJsonEffect = Schema.decodeUnknownEffect(JsonUnknown);
const decodeSentId = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String })),
);

const makeOutput = (partial: Partial<ProcessRunOutput>): ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  code: 0 as ProcessRunOutput["code"],
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
  ...partial,
});

const fakeRunner = (
  impl: (input: ProcessRunInput) => ProcessRunOutput,
): { readonly service: ProcessRunner["Service"]; readonly calls: ProcessRunInput[] } => {
  const calls: ProcessRunInput[] = [];
  return {
    calls,
    service: {
      run: (input) =>
        Effect.sync(() => {
          calls.push(input);
          return impl(input);
        }),
    },
  };
};

const installBridge = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  const probes = path.join(dir, "director-probes");
  yield* fs.makeDirectory(probes, { recursive: true });
  const script = path.join(probes, "external-inbox-questions");
  yield* fs.writeFileString(script, "#!/bin/sh\nexit 0\n");
  yield* fs.chmod(script, 0o755);
  return { fs, path, dir };
});

describe("ExternalInboxBridge", () => {
  it.layer(NodeServices.layer)("list and answer via local executable bridge", (it) => {
    it.effect("returns [] cleanly when no bridge script is installed", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const runner = fakeRunner(() => makeOutput({ stdout: "{}" }));
        const questions = yield* listExternalQuestions({
          runner: runner.service,
          fs,
          path,
          baseDir: dir,
        });
        expect(questions).toEqual([]);
        expect(runner.calls).toHaveLength(0);
      }),
    );

    it.effect("decodes open Team Inbox questions returned by the bridge", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const probes = path.join(dir, "director-probes");
        yield* fs.makeDirectory(probes, { recursive: true });
        const script = path.join(probes, "external-inbox-questions");
        yield* fs.writeFileString(script, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(script, 0o755);

        const runner = fakeRunner(() =>
          makeOutput({
            stdout: encodeJson({
              questions: [
                {
                  id: "q-1",
                  lane: "inbox",
                  question: "Can we include drone coverage for Michelle's venue?",
                  clientName: "Michelle Lee",
                  clientMessage: "Do you fly drones at Villa Siena?",
                  proposedReply: null,
                  channel: "EMAIL",
                  subject: "Drone question",
                  urgent: true,
                  portalUrl: "https://portal.example.test/inbox?conversationId=conv-1",
                  createdAt: "2026-11-29T18:00:00.000Z",
                  ageMinutes: 12,
                },
                {
                  id: "q-2",
                  lane: "inbox",
                  question: "What should Team Inbox tell Sam?",
                  clientName: "Sam Ortiz",
                  clientMessage: null,
                  proposedReply: null,
                  channel: "SMS",
                  subject: null,
                  urgent: false,
                  portalUrl: "https://portal.example.test/inbox?conversationId=conv-2",
                  createdAt: "2026-11-29T17:00:00.000Z",
                  ageMinutes: 72,
                  conversationId: "conv-2",
                  collapsedCount: 2,
                  collapsedQuestionIds: ["q-2b"],
                  repliedSinceAsked: { at: "2026-11-29T17:30:00.000Z", by: "Team Inbox" },
                },
              ],
            }),
          }),
        );

        const questions = yield* listExternalQuestions({
          runner: runner.service,
          fs,
          path,
          baseDir: dir,
        });
        expect(questions).toHaveLength(2);
        expect(questions[0]?.id).toBe("q-1");
        expect(questions[0]?.urgent).toBe(true);
        expect(questions[0]?.repliedSinceAsked).toBeUndefined();
        expect(questions[1]?.repliedSinceAsked).toEqual({
          at: "2026-11-29T17:30:00.000Z",
          by: "Team Inbox",
        });
        expect(questions[1]?.collapsedQuestionIds).toEqual(["q-2b"]);
        expect(runner.calls[0]?.args).toEqual(["list"]);
      }),
    );

    it.effect("sends the owner's answer payload on stdin and respects thisClientOnly", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const probes = path.join(dir, "director-probes");
        yield* fs.makeDirectory(probes, { recursive: true });
        const script = path.join(probes, "external-inbox-questions");
        yield* fs.writeFileString(script, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(script, 0o755);

        const runner = fakeRunner(() => makeOutput({ stdout: encodeJson({ ok: true }) }));

        yield* answerExternalQuestion({
          runner: runner.service,
          fs,
          path,
          baseDir: dir,
          questionId: "q-1",
          answer: "Yes, included when FAA airspace allows.",
          thisClientOnly: true,
        });

        expect(runner.calls).toHaveLength(1);
        expect(runner.calls[0]?.args).toEqual(["answer"]);
        const sent = yield* decodeJsonEffect(runner.calls[0]?.stdin ?? "{}");
        expect(sent).toEqual({
          id: "q-1",
          answer: "Yes, included when FAA airspace allows.",
          thisClientOnly: true,
        });
      }),
    );

    it.effect("fails with DirectorBoardError when the bridge returns an error", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const probes = path.join(dir, "director-probes");
        yield* fs.makeDirectory(probes, { recursive: true });
        const script = path.join(probes, "external-inbox-questions");
        yield* fs.writeFileString(script, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(script, 0o755);

        const runner = fakeRunner(() =>
          makeOutput({
            code: 1 as ProcessRunOutput["code"],
            stdout: encodeJson({ ok: false, detail: "Question already answered" }),
          }),
        );

        const err = yield* answerExternalQuestion({
          runner: runner.service,
          fs,
          path,
          baseDir: dir,
          questionId: "q-1",
          answer: "Yes",
          thisClientOnly: false,
        }).pipe(Effect.flip);

        expect(err.reason).toBe("storage");
        expect(err.detail).toContain("Question already answered");
      }),
    );

    it.effect(
      "sends noReplyNeeded=true when dismissing a Team Inbox question without an answer",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped();
          const probes = path.join(dir, "director-probes");
          yield* fs.makeDirectory(probes, { recursive: true });
          const script = path.join(probes, "external-inbox-questions");
          yield* fs.writeFileString(script, "#!/bin/sh\nexit 0\n");
          yield* fs.chmod(script, 0o755);

          const runner = fakeRunner(() =>
            makeOutput({ stdout: encodeJson({ ok: true, noReplyNeeded: true }) }),
          );

          yield* answerExternalQuestion({
            runner: runner.service,
            fs,
            path,
            baseDir: dir,
            questionId: "q-spam",
            answer: "",
            thisClientOnly: true,
            noReplyNeeded: true,
          });

          const sent = yield* decodeJsonEffect(runner.calls[0]?.stdin ?? "{}");
          expect(sent).toEqual({
            id: "q-spam",
            answer: "",
            thisClientOnly: true,
            noReplyNeeded: true,
          });
        }),
    );

    it.effect("sends a dismissal note as the reason, never as an answer", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const probes = path.join(dir, "director-probes");
        yield* fs.makeDirectory(probes, { recursive: true });
        const script = path.join(probes, "external-inbox-questions");
        yield* fs.writeFileString(script, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(script, 0o755);

        const runner = fakeRunner(() =>
          makeOutput({ stdout: encodeJson({ ok: true, noReplyNeeded: true }) }),
        );

        yield* answerExternalQuestion({
          runner: runner.service,
          fs,
          path,
          baseDir: dir,
          questionId: "q-spam",
          answer: "  spam, ignore  ",
          thisClientOnly: false,
          noReplyNeeded: true,
        });

        const sent = yield* decodeJsonEffect(runner.calls[0]?.stdin ?? "{}");
        expect(sent).toEqual({
          id: "q-spam",
          answer: "",
          thisClientOnly: true,
          noReplyNeeded: true,
          reason: "spam, ignore",
        });
      }),
    );

    it.effect("fails a dismissal the portal did not confirm (a portal without the feature)", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const probes = path.join(dir, "director-probes");
        yield* fs.makeDirectory(probes, { recursive: true });
        const script = path.join(probes, "external-inbox-questions");
        yield* fs.writeFileString(script, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(script, 0o755);

        // An older portal saves the request as an ordinary answer and replies ok without the flag.
        const runner = fakeRunner(() => makeOutput({ stdout: encodeJson({ ok: true }) }));

        const err = yield* answerExternalQuestion({
          runner: runner.service,
          fs,
          path,
          baseDir: dir,
          questionId: "q-spam",
          answer: "spam, ignore",
          thisClientOnly: true,
          noReplyNeeded: true,
        }).pipe(Effect.flip);

        expect(err.reason).toBe("storage");
        expect(err.detail).toContain("did not confirm");
      }),
    );

    it.effect("rejects an empty answer when noReplyNeeded is not set", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const runner = fakeRunner(() => makeOutput({ stdout: encodeJson({ ok: true }) }));

        const err = yield* answerExternalQuestion({
          runner: runner.service,
          fs,
          path,
          baseDir: dir,
          questionId: "q-empty",
          answer: "   ",
          thisClientOnly: true,
        }).pipe(Effect.flip);

        expect(err.reason).toBe("invalid_state");
        expect(runner.calls).toHaveLength(0);
      }),
    );
    it.effect("leaves thisClientOnly out when Owner keeps the answer for future clients", () =>
      Effect.gen(function* () {
        const { fs, path, dir } = yield* installBridge;
        const runner = fakeRunner(() => makeOutput({ stdout: encodeJson({ ok: true }) }));

        yield* answerExternalQuestion({
          runner: runner.service,
          fs,
          path,
          baseDir: dir,
          questionId: "q-1",
          answer: "Drone coverage is included when airspace allows.",
          thisClientOnly: false,
          siblingQuestionIds: ["q-0"],
        });

        // An explicit `false` would override the portal's own "for this client only" detection.
        expect(runner.calls).toHaveLength(1);
        const sent = yield* decodeJsonEffect(runner.calls[0]?.stdin ?? "{}");
        expect(sent).toEqual({
          id: "q-1",
          answer: "Drone coverage is included when airspace allows.",
        });
      }),
    );

    it.effect("closes the questions a dismissed card stood for", () =>
      Effect.gen(function* () {
        const { fs, path, dir } = yield* installBridge;
        const runner = fakeRunner(() =>
          makeOutput({ stdout: encodeJson({ ok: true, noReplyNeeded: true }) }),
        );

        yield* answerExternalQuestion({
          runner: runner.service,
          fs,
          path,
          baseDir: dir,
          questionId: "q-new",
          answer: "already handled",
          thisClientOnly: false,
          noReplyNeeded: true,
          siblingQuestionIds: ["q-old", "q-new", "q-old"],
        });

        const sentIds: unknown[] = [];
        for (const call of runner.calls) {
          const sent = yield* decodeJsonEffect(call.stdin ?? "{}");
          sentIds.push(sent);
        }
        expect(sentIds).toEqual([
          {
            id: "q-new",
            answer: "",
            thisClientOnly: true,
            noReplyNeeded: true,
            reason: "already handled",
          },
          {
            id: "q-old",
            answer: "",
            thisClientOnly: true,
            noReplyNeeded: true,
            reason: "already handled",
          },
        ]);
      }),
    );

    it.effect("reports earlier questions it could not close after closing the shown one", () =>
      Effect.gen(function* () {
        const { fs, path, dir } = yield* installBridge;
        const runner = fakeRunner((input) =>
          (input.stdin ?? "").includes("q-old")
            ? makeOutput({
                code: 1 as ProcessRunOutput["code"],
                stdout: encodeJson({ ok: false, detail: "boom" }),
              })
            : makeOutput({ stdout: encodeJson({ ok: true, noReplyNeeded: true }) }),
        );

        const err = yield* answerExternalQuestion({
          runner: runner.service,
          fs,
          path,
          baseDir: dir,
          questionId: "q-new",
          answer: "",
          thisClientOnly: true,
          noReplyNeeded: true,
          siblingQuestionIds: ["q-old"],
        }).pipe(Effect.flip);

        expect(runner.calls).toHaveLength(2);
        expect(err.reason).toBe("storage");
        expect(err.detail).toContain("1 earlier question");
      }),
    );

    it.effect("counts an already-answered or unclosable sibling as done, not as a failure", () =>
      Effect.gen(function* () {
        const { fs, path, dir } = yield* installBridge;
        const runner = fakeRunner((input) => {
          const stdin = input.stdin ?? "";
          if (stdin.includes("q-answered")) {
            return makeOutput({
              code: 1 as ProcessRunOutput["code"],
              stdout: encodeJson({ error: "already_answered", detail: "Closed by the owner." }),
            });
          }
          if (stdin.includes("q-nurture")) {
            return makeOutput({
              code: 1 as ProcessRunOutput["code"],
              stdout: encodeJson({ error: "lane_not_supported", detail: "A nurture question..." }),
            });
          }
          return makeOutput({ stdout: encodeJson({ ok: true, noReplyNeeded: true }) });
        });

        const outcome = yield* answerExternalQuestion({
          runner: runner.service,
          fs,
          path,
          baseDir: dir,
          questionId: "q-new",
          answer: "",
          thisClientOnly: false,
          noReplyNeeded: true,
          siblingQuestionIds: ["q-answered", "q-nurture"],
        });

        expect(runner.calls).toHaveLength(3);
        expect(outcome.sharedAnswerSaved).toBeNull();
      }),
    );

    it.effect("still fails when the shown question itself is refused", () =>
      Effect.gen(function* () {
        const { fs, path, dir } = yield* installBridge;
        const runner = fakeRunner(() =>
          makeOutput({
            code: 1 as ProcessRunOutput["code"],
            stdout: encodeJson({ error: "already_answered", detail: "Closed by the owner." }),
          }),
        );

        const err = yield* answerExternalQuestion({
          runner: runner.service,
          fs,
          path,
          baseDir: dir,
          questionId: "q-new",
          answer: "",
          thisClientOnly: false,
          noReplyNeeded: true,
          siblingQuestionIds: ["q-old"],
        }).pipe(Effect.flip);

        expect(runner.calls).toHaveLength(1);
        expect(err.detail).toBe("Closed by the owner.");
      }),
    );

    it.effect("reports whether the portal kept a shared answer for future clients", () =>
      Effect.gen(function* () {
        const { fs, path, dir } = yield* installBridge;
        const answer = (stdout: Record<string, unknown>) =>
          answerExternalQuestion({
            runner: fakeRunner(() => makeOutput({ stdout: encodeJson(stdout) })).service,
            fs,
            path,
            baseDir: dir,
            questionId: "q-1",
            answer: "Drone coverage is included when airspace allows.",
            thisClientOnly: false,
          });

        expect(yield* answer({ ok: true, sharedAnswerId: "shared-1" })).toEqual({
          sharedAnswerSaved: true,
        });
        expect(yield* answer({ ok: true, sharedAnswerId: null })).toEqual({
          sharedAnswerSaved: false,
        });
        // An older portal that does not say: claim nothing.
        expect(yield* answer({ ok: true })).toEqual({ sharedAnswerSaved: null });
      }),
    );

    it.effect("closes siblings the server's snapshot allows, and only on a dismissal", () =>
      Effect.gen(function* () {
        const { fs, path, dir } = yield* installBridge;
        const runner = fakeRunner(() =>
          makeOutput({
            stdout: encodeJson({ ok: true, noReplyNeeded: true, sharedAnswerId: null }),
          }),
        );
        const asked: string[] = [];
        const siblingsFor = (questionId: string) =>
          Effect.sync(() => {
            asked.push(questionId);
            return questionId === "q-replied" ? ["q-older"] : [];
          });
        const run = (questionId: string, noReplyNeeded: boolean) =>
          runExternalAnswerCommand({
            runner: runner.service,
            fs,
            path,
            baseDir: dir,
            command: { questionId, answer: noReplyNeeded ? "" : "Yes.", noReplyNeeded },
            siblingsFor,
          });

        yield* run("q-replied", true);
        yield* run("q-waiting", true);
        yield* run("q-answer", false);

        const sentIds: string[] = [];
        for (const call of runner.calls) {
          const sent = yield* decodeSentId(call.stdin ?? "{}");
          sentIds.push(sent.id);
        }
        expect(sentIds).toEqual(["q-replied", "q-older", "q-waiting", "q-answer"]);
        expect(asked).toEqual(["q-replied", "q-waiting"]);
      }),
    );
  });
});
