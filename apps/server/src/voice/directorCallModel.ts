import {
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  type DirectorCallModel,
  type ModelSelection,
  ProviderDriverKind,
  type ServerProvider,
  type ServerSettings,
  isProviderAvailable,
  isProviderTextGenerationCapable,
} from "@t3tools/contracts";
import { codexModelFamily } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import { ProviderInstanceRegistry } from "../provider/Services/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { streamLocalChat, type LocalChatOutcome, type LocalChatTarget } from "./localChatStream.ts";

const MAX_REPLY_CHARS = 16_000;
const ANTIGRAVITY = ProviderDriverKind.make("antigravity");

class NoUsableReply extends Schema.TaggedError<NoUsableReply>()("NoUsableReply", {}) {}

/**
 * Whether this server was given a model of its own to answer calls with, working or not. While it
 * is, what people say goes nowhere else: a model that is down, slow, turned off or set up wrong is
 * reported, never replaced. So this asks only what was set up and leaves out whether it is any use.
 */
const localModelSetUp = (settings: Pick<ServerSettings, "providerInstances">): boolean =>
  process.env.CODEWRENCH_DIRECTOR_QWEN_URL !== undefined ||
  process.env.CODEWRENCH_DIRECTOR_BACKGROUND_URL !== undefined ||
  process.env.CODEWRENCH_VOICE_DIRECTOR_INSTANCE !== undefined ||
  process.env.CODEWRENCH_VOICE_DIRECTOR_MODEL !== undefined ||
  Object.hasOwn(settings.providerInstances, "local");

/** The provider picked on the call screen. It hands back a whole reply, never a piece of one. */
export interface ChosenCallModel {
  readonly instanceId: ModelSelection["instanceId"];
  readonly dedicated: false;
  readonly ask: (system: string, user: string) => Effect.Effect<string, NoUsableReply>;
}

export const isChosen = (target: LocalChatTarget | ChosenCallModel): target is ChosenCallModel =>
  "ask" in target;

/**
 * One question to whichever model answers calls. The local one's words arrive as it writes them, a
 * picked provider's all at once. `local` is only for the local one.
 */
export const streamChat = <E, R>(
  target: LocalChatTarget | ChosenCallModel,
  prompt: { readonly system: string; readonly user: string },
  local: Readonly<Record<string, unknown>>,
  onText: (piece: string) => Effect.Effect<void, E, R>,
): Effect.Effect<LocalChatOutcome, never, R> => {
  const unfinished = Effect.orElseSucceed((): LocalChatOutcome => ({
    refused: false,
    complete: false,
  }));
  return isChosen(target)
    ? target
        .ask(prompt.system, prompt.user)
        .pipe(Effect.flatMap(onText), Effect.as({ refused: false, complete: true }), unfinished)
    : streamLocalChat(
        target,
        {
          ...local,
          messages: [
            { role: "system", content: prompt.system },
            { role: "user", content: prompt.user },
          ],
        },
        onText,
      ).pipe(unfinished);
};

const isReady = (instance: ProviderInstance, snapshot: ServerProvider) =>
  instance.enabled &&
  instance.textGeneration.answerCall !== undefined &&
  snapshot.enabled &&
  snapshot.status === "ready" &&
  snapshot.auth.status !== "unauthenticated" &&
  isProviderAvailable(snapshot) &&
  isProviderTextGenerationCapable(snapshot);

/** The quick model this provider already does short jobs with, or else its first one. */
const quickModel = (instance: ProviderInstance, snapshot: ServerProvider) => {
  const usual = DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[instance.driverKind];
  const listed = snapshot.models.find(
    ({ slug }) => slug === usual || (usual !== undefined && codexModelFamily(slug) === usual),
  );
  if (listed) return { model: listed.slug, modelName: listed.name };
  // Its default is a stand-in for whatever the signed-in account gets, so it is never listed.
  if (usual && instance.driverKind === ANTIGRAVITY) return { model: usual, modelName: "" };
  const first = snapshot.models[0];
  return first ? { model: first.slug, modelName: first.name } : null;
};

const withoutFence = (reply: string) =>
  /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(reply)?.[1] ?? reply.trim();

export const makeDirectorCallModel = Effect.gen(function* () {
  const settingsOpt = yield* Effect.serviceOption(ServerSettingsService);
  const registryOpt = yield* Effect.serviceOption(ProviderInstanceRegistry);

  /** Null while a model of this server's own is set up, and whenever that cannot be told. */
  const cloudSettings = Option.isNone(settingsOpt)
    ? Effect.succeed(null)
    : settingsOpt.value.getSettings.pipe(
        Effect.tap((settings) =>
          // Kept, a pick would quietly come back into use the day the local model is taken away.
          settings.directorCallModel && localModelSetUp(settings)
            ? settingsOpt.value.updateSettings({ directorCallModel: null }).pipe(Effect.ignore)
            : Effect.void,
        ),
        Effect.map((settings) => (localModelSetUp(settings) ? null : settings)),
        Effect.orElseSucceed(() => null),
      );

  const usable = (instance: ProviderInstance) =>
    instance.snapshot.getSnapshot.pipe(
      Effect.map((snapshot) => (isReady(instance, snapshot) ? snapshot : null)),
    );

  /** The provider that answers calls, or null when nobody picked one that can be used now. */
  const chosen = Effect.gen(function* () {
    const selection = (yield* cloudSettings)?.directorCallModel;
    if (!selection || Option.isNone(registryOpt)) return null;
    const instance = yield* registryOpt.value.getInstance(selection.instanceId);
    const answerCall = instance?.textGeneration.answerCall;
    if (!instance || !answerCall) return null;
    const snapshot = yield* usable(instance);
    // The one it was offered with, whatever was saved: a slow or costly model has no place on a call.
    const model = snapshot && quickModel(instance, snapshot)?.model;
    if (!model) return null;
    const modelSelection: ModelSelection = { instanceId: selection.instanceId, model };
    return {
      instanceId: selection.instanceId,
      dedicated: false,
      ask: (system, user) =>
        Effect.gen(function* () {
          // Since this turn began, somebody may have picked another, none, or set up a local model.
          if ((yield* cloudSettings)?.directorCallModel?.instanceId !== selection.instanceId)
            return yield* new NoUsableReply();
          const { reply } = yield* answerCall({ system, user, modelSelection }).pipe(
            // What went wrong can quote what was said, so only who it happened to is written down.
            Effect.tapError(() =>
              Effect.logWarning("The provider picked for Director calls gave no answer", {
                instanceId: selection.instanceId,
              }),
            ),
            Effect.mapError(() => new NoUsableReply()),
          );
          if (reply.length > MAX_REPLY_CHARS) return yield* new NoUsableReply();
          return withoutFence(reply);
        }),
    } satisfies ChosenCallModel;
  });

  /** What the call screen shows. `localReady` says whether this server's own model can be reached. */
  const status = (localReady: boolean) =>
    Effect.gen(function* () {
      if (!(yield* cloudSettings))
        return { ready: localReady, local: true, chosen: null, choices: [] } as DirectorCallModel;
      const instances = Option.isNone(registryOpt) ? [] : yield* registryOpt.value.listInstances;
      const choices = yield* Effect.forEach(instances, (instance) =>
        usable(instance).pipe(
          Effect.map((snapshot) => {
            const quick = snapshot && quickModel(instance, snapshot);
            if (!snapshot || !quick) return [];
            const name = instance.displayName ?? snapshot.displayName ?? instance.instanceId;
            return [{ instanceId: instance.instanceId, name, ...quick }];
          }),
        ),
      );
      const picked = yield* chosen;
      return {
        ready: picked !== null,
        local: false,
        chosen: picked?.instanceId ?? null,
        choices: choices.flat(),
      } satisfies DirectorCallModel;
    });

  return { chosen, status };
});
