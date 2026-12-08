import * as DictationPolish from "./DictationPolish.ts";
import { handleDictationPolish } from "./polishHttp.ts";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { requireEnvironmentScope } from "../auth/http.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
export const voiceHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "voice",
  Effect.fnUntraced(function* (handlers) {
    const voice = yield* VoiceConversation.VoiceConversation;
    const polish = yield* DictationPolish.DictationPolish;
    const director = yield* VoiceDirectorTools.VoiceDirectorTools;
    return handlers
      .handle("polish", ({ payload }) => handleDictationPolish(polish, payload))
      .handle("status", () =>
        requireEnvironmentScope(AuthOrchestrationReadScope).pipe(Effect.andThen(voice.status)),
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
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(director.turn(payload)),
        ),
      )
      .handle("localTranscribe", ({ payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(voice.localTranscribe(payload)),
        ),
      )
      .handle("localSpeak", ({ payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(voice.localSpeak(payload)),
        ),
      );
  }),
);
