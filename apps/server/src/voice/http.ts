import * as DictationPolish from "./DictationPolish.ts";
import { handleDictationPolish } from "./polishHttp.ts";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  VoiceConversationError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { requireEnvironmentScope } from "../auth/http.ts";
import { isOwnerSession } from "../auth/RpcAuthorization.ts";
import * as DirectorRing from "../push/DirectorRing.ts";
import * as VoiceCallQuality from "./voiceCallQuality.ts";
import * as VoiceComputer from "./VoiceComputer.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorStream from "./VoiceDirectorStream.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
import * as VoiceLock from "./VoiceLock.ts";
import { asSpokenTurn } from "./voiceTurnDeadline.ts";
import * as VoiceTurnEnd from "./VoiceTurnEnd.ts";
import * as VoiceTurnOnce from "./voiceTurnOnce.ts";

const requireCaller = requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
  Effect.map(({ subject, scopes }) => isOwnerSession({ subject, scopes: [...scopes] })),
);
/**
 * Who a call belongs to. The owner stays the same person when a dropped connection comes back
 * another way, such as through the relay. Anyone else is their session: `subject` only says what
 * kind of guest they are, and two guests must never share a call.
 */
const requireNamedCaller = requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
  Effect.map(({ sessionId, subject, scopes }) => {
    const isOwner = isOwnerSession({ subject, scopes: [...scopes] });
    return { isOwner, caller: isOwner ? "owner" : `other:${sessionId}` };
  }),
);

export const voiceHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "voice",
  Effect.fnUntraced(function* (handlers) {
    const voice = yield* VoiceConversation.VoiceConversation;
    const polish = yield* DictationPolish.DictationPolish;
    const director = yield* VoiceDirectorTools.VoiceDirectorTools;
    const conversation = yield* VoiceDirectorStream.VoiceDirectorStream;
    const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
    const turnEnd = yield* VoiceTurnEnd.VoiceTurnEnd;
    const computer = yield* VoiceComputer.VoiceComputer;
    const lock = yield* VoiceLock.VoiceLock;
    const ring = yield* DirectorRing.DirectorRing;
    const quality = yield* VoiceCallQuality.VoiceCallQuality;
    const once = yield* VoiceTurnOnce.make;
    /** May listen a second time for somebody's "stop", which the words already here don't wait for. */
    const stopEarly = (input: Parameters<typeof computer.hearEarly>[0]) =>
      computer.hearEarly(input).pipe(Effect.forkDetach({ startImmediately: true }));
    /** The words matter more: without this look the computer asks before it closes anything. */
    const audioArrived = (isOwner: boolean) =>
      computer.audioArrived({ isOwner }).pipe(Effect.ignoreCause({ log: true }));
    return handlers
      .handle("polish", ({ payload }) => handleDictationPolish(polish, payload))
      .handle("status", () =>
        requireEnvironmentScope(AuthOrchestrationReadScope).pipe(
          Effect.andThen(voice.status),
          Effect.flatMap((status) =>
            llm.callModel
              ? llm.callModel.pipe(Effect.map((directorModel) => ({ ...status, directorModel })))
              : Effect.succeed(status),
          ),
        ),
      )
      .handle("configure", ({ payload }) =>
        requireEnvironmentScope(AuthAccessWriteScope).pipe(
          Effect.andThen(voice.configure(payload.apiKey, payload.provider)),
        ),
      )
      .handle("token", ({ payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(voice.token(payload.purpose)),
        ),
      )
      .handle("create", ({ payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(voice.create(payload)),
        ),
      )
      .handle("director", ({ payload }) =>
        requireNamedCaller.pipe(
          Effect.flatMap(({ isOwner, caller }) =>
            Effect.gen(function* () {
              const arrivedAt = yield* Clock.currentTimeMillis;
              const { turn, hear, reply } = yield* once.claim(caller, payload);
              const answered = yield* hear(computer.hear({ turn, isOwner }));
              return yield* reply(
                answered === null
                  ? director.turn(turn).pipe(asSpokenTurn(arrivedAt))
                  : quality
                      .answering(
                        turn.callId,
                        turn.text ?? "",
                      )(answered)
                      .pipe(
                        // The microphone may bring it back.
                        Effect.tap(
                          ({ speech }) => director.noteSaying?.(turn.callId, speech) ?? Effect.void,
                        ),
                      ),
              );
            }),
          ),
          Effect.tap(() =>
            payload.action === "start" && payload.localSpeech
              ? voice.prepareLocalSpeech
              : Effect.void,
          ),
        ),
      )
      .handle("directorStream", ({ payload }) =>
        requireNamedCaller.pipe(
          Effect.tap(
            payload.turn.action === "start" && (payload.speech || payload.turn.localSpeech)
              ? voice.prepareLocalSpeech
              : Effect.void,
          ),
          Effect.flatMap(({ isOwner, caller }) =>
            Effect.gen(function* () {
              const arrivedAt = yield* Clock.currentTimeMillis;
              const { turn, hear, reply } = yield* once.claim(caller, payload.turn);
              const answered = yield* hear(
                computer.hear({ turn, isOwner, streamed: true, timing: payload.timing }),
              );
              return { turn, answered, reply, arrivedAt };
            }),
          ),
          Effect.map(({ turn, answered, reply, arrivedAt }) =>
            HttpServerResponse.stream(
              conversation
                .turn(
                  { ...payload, turn },
                  answered
                    ? reply(quality.answering(turn.callId, turn.text ?? "")(answered))
                    : undefined,
                  reply,
                  arrivedAt,
                )
                .pipe(
                  Stream.map((event) => `${JSON.stringify(event)}\n`),
                  Stream.encodeText,
                ),
              {
                contentType: "application/x-ndjson",
                // Compression would hold sentences back until the whole reply is made.
                headers: { "cache-control": "no-store, no-transform", "x-accel-buffering": "no" },
              },
            ),
          ),
        ),
      )
      .handle("turnEnd", ({ payload }) =>
        requireCaller.pipe(
          Effect.flatMap((isOwner) =>
            audioArrived(isOwner).pipe(
              Effect.andThen(
                quality.hearing(payload.outsideCall ? null : payload.callId)(
                  turnEnd.listen(payload),
                  false,
                ),
              ),
              Effect.tap((heard) => stopEarly({ clip: payload, heard, isOwner })),
            ),
          ),
        ),
      )
      .handle("localTranscribe", ({ payload }) =>
        requireCaller.pipe(
          Effect.flatMap((isOwner) =>
            audioArrived(isOwner).pipe(
              Effect.andThen(
                quality.hearing(payload.outsideCall ? null : payload.callId)(
                  voice.localTranscribe(payload),
                  true,
                ),
              ),
              Effect.tap((heard) => stopEarly({ clip: payload, heard, isOwner })),
            ),
          ),
        ),
      )
      .handle("voiceLock", () =>
        requireEnvironmentScope(AuthOrchestrationReadScope).pipe(Effect.andThen(lock.status)),
      )
      .handle("changeVoiceLock", ({ payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(lock.change(payload)),
        ),
      )
      .handle("localSpeak", ({ payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(voice.localSpeak(payload)),
        ),
      )
      .handle("soundStarted", ({ payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(quality.soundStarted(payload)),
        ),
      )
      .handle("directorRing", ({ payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(ring.request(payload)),
          Effect.catchTags({
            DirectorRingError: () => Effect.fail(new VoiceConversationError({ reason: "storage" })),
          }),
        ),
      );
  }),
);
