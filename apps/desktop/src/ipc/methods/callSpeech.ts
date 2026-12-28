import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import { getDesktopUrl } from "../../electron/ElectronProtocol.ts";
import { ElectronWindow } from "../../electron/ElectronWindow.ts";
import { createNativeCallSpeech } from "../../voice/NativeCallSpeech.ts";
import * as Channels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { findNativeHelper } from "./dictation.ts";

class UntrustedCallSpeechSender extends Schema.TaggedError<UntrustedCallSpeechSender>()(
  "UntrustedCallSpeechSender",
  {},
) {}

const trustedOwner = Effect.fn(function* (event?: DesktopIpc.DesktopIpcInvokeEvent) {
  const main = yield* (yield* ElectronWindow).main;
  const environment = yield* DesktopEnvironment;
  if (
    Option.isNone(main) ||
    !event?.senderFrame ||
    event.senderFrame.parent !== null ||
    main.value.webContents.id !== event.sender.id ||
    !event.senderFrame.url.startsWith(getDesktopUrl(environment.isDevelopment))
  ) {
    return yield* new UntrustedCallSpeechSender();
  }
  return main.value.webContents;
});

const SessionId = Schema.String.check(Schema.isMaxLength(64));
const SpeechResult = Schema.NullOr(Schema.String);

export function callSpeechMethods(speech: ReturnType<typeof createNativeCallSpeech>) {
  const start = DesktopIpc.makeIpcMethod({
    channel: Channels.NATIVE_CALL_SPEECH_START_CHANNEL,
    payload: Schema.Void,
    result: SpeechResult,
    handler: Effect.fn(function* (_, event) {
      const owner = yield* trustedOwner(event);
      const helper = yield* findNativeHelper;
      if (!helper || owner.isDestroyed()) return null;
      return yield* Effect.promise(() => speech.start(owner, helper));
    }),
  });
  const append = DesktopIpc.makeIpcMethod({
    channel: Channels.NATIVE_CALL_SPEECH_APPEND_CHANNEL,
    payload: Schema.Struct({ sessionId: SessionId, pcm: Schema.Uint8Array }),
    result: SpeechResult,
    handler: Effect.fn(function* ({ sessionId, pcm }, event) {
      return speech.append(yield* trustedOwner(event), sessionId, pcm);
    }),
  });
  const finish = DesktopIpc.makeIpcMethod({
    channel: Channels.NATIVE_CALL_SPEECH_FINISH_CHANNEL,
    payload: SessionId,
    result: SpeechResult,
    handler: Effect.fn(function* (sessionId, event) {
      const owner = yield* trustedOwner(event);
      return yield* Effect.promise(() => speech.finish(owner, sessionId));
    }),
  });
  const cancel = DesktopIpc.makeIpcMethod({
    channel: Channels.NATIVE_CALL_SPEECH_CANCEL_CHANNEL,
    payload: SessionId,
    result: Schema.Void,
    handler: Effect.fn(function* (sessionId, event) {
      speech.cancel(yield* trustedOwner(event), sessionId);
    }),
  });
  return { start, append, finish, cancel };
}

export const installCallSpeech = Effect.fn(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const speech = createNativeCallSpeech();
  yield* Effect.addFinalizer(() => Effect.sync(speech.dispose));
  const methods = callSpeechMethods(speech);
  yield* ipc.handle(methods.start);
  yield* ipc.handle(methods.append);
  yield* ipc.handle(methods.finish);
  yield* ipc.handle(methods.cancel);
});
