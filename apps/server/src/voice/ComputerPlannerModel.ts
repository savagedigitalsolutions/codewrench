import * as NodeHttp2 from "node:http2";

import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { parsePlannerAction, plannerActionJsonSchema } from "./ComputerPlannerActions.ts";
import type {
  OpenPlannerLine,
  PlannerLine,
  PlannerReply,
  PlanningUnavailableReason,
} from "./ComputerPlannerAsk.ts";
import { makePlannerConnection, type PostResult } from "./ComputerPlannerConnection.ts";
import type { PlannerPrompt } from "./ComputerPlannerPrompt.ts";

/**
 * Asks Claude Sonnet 5.6 for a planner step, twice at the same moment. It is asked the way it was
 * tested, which was through Claude Code: the answer comes as a call of the `StructuredOutput` tool,
 * with the screen's own refs in the schema, adaptive thinking and low effort.
 *
 * Only this model, only at Anthropic and only on the planner's own key: there is no fallback to
 * another of any of them, and no other key on this server is looked at. Screen text goes out in
 * the prompt, so the log gets numbers and fixed words only. Never log or rethrow a cause here.
 *
 * Nothing calls this yet.
 */

const MODEL = "claude-sonnet-5-6";
const ANSWER_TOOL = "StructuredOutput";
/** Claude Code's own words, because the model was tested with them. */
const ANSWER_TOOL_DESCRIPTION =
  "Use this tool to return your final response in the requested structured format. You MUST call this tool exactly once at the end of your response to provide the structured output.";
/** Thinking counts too. A reply that needs more than this would come too late to be of use. */
const MAX_ANSWER_TOKENS = 4_096;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_REPLY_BYTES = 64 * 1024;
const ANSWER_WITHIN = "15 seconds";

const DEFAULT_REQUESTS_PER_CALL = 120;
const DEFAULT_REQUESTS_PER_MONTH = 3_000;

/**
 * The key's name in the server's secret store. It is kept there under a name of its own, not as an
 * entry of the agents' vault, because every entry there can be handed to the agent that owns it.
 * It is not read from the environment either: the agents this server starts inherit that.
 */
export const PLANNER_KEY_SECRET = "workbench-computer-planner-anthropic";

const PlannerLimitsConfig = Config.all({
  perCall: Config.option(Config.String("CODEWRENCH_PLANNER_REQUESTS_PER_CALL")),
  perMonth: Config.option(Config.String("CODEWRENCH_PLANNER_REQUESTS_PER_MONTH")),
});

/** Where the requests go. Only tests set it, so no setting can send a screen anywhere else. */
export const PlannerConnect = Context.Reference<() => NodeHttp2.ClientHttp2Session>(
  "t3/voice/PlannerConnect",
  { defaultValue: () => () => NodeHttp2.connect("https://api.anthropic.com") },
);

export class ComputerPlannerModel extends Context.Service<
  ComputerPlannerModel,
  { readonly open: OpenPlannerLine }
>()("t3/voice/ComputerPlannerModel") {}

const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const toJson = Schema.encodeSync(UnknownJson);

const MonthCount = Schema.Struct({
  month: Schema.String,
  requests: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
const decodeMonthCount = Schema.decodeEffect(Schema.fromJsonString(MonthCount));

const Tokens = Schema.optionalKey(Schema.NullOr(Schema.Number));
const decodeMessage = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      stop_reason: Schema.NullOr(Schema.String),
      content: Schema.Array(Schema.Unknown),
      usage: Schema.optionalKey(
        Schema.Struct({
          input_tokens: Tokens,
          cache_read_input_tokens: Tokens,
          cache_creation_input_tokens: Tokens,
          output_tokens: Tokens,
        }),
      ),
    }),
  ),
);
const decodeToolUse = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("tool_use"),
    name: Schema.Literal(ANSWER_TOOL),
    input: Schema.Struct({ next: Schema.Unknown }),
  }),
);
const decodeRefusal = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        type: Schema.String,
        message: Schema.optionalKey(Schema.String),
        details: Schema.optionalKey(
          Schema.NullOr(Schema.Struct({ error_code: Schema.optionalKey(Schema.String) })),
        ),
      }),
    }),
  ),
);

const requestBody = (prompt: PlannerPrompt): string =>
  toJson({
    model: MODEL,
    max_tokens: MAX_ANSWER_TOKENS,
    thinking: { type: "adaptive", display: "omitted" },
    output_config: { effort: "low" },
    // The API reads the tools before the system text, so the part that is cached holds the refs of
    // this screen. It is found again only by a step that shows the same ones.
    tools: [
      {
        name: ANSWER_TOOL,
        description: ANSWER_TOOL_DESCRIPTION,
        input_schema: {
          type: "object",
          properties: { next: plannerActionJsonSchema(prompt.refs) },
          required: ["next"],
          additionalProperties: false,
        },
      },
    ],
    system: [{ type: "text", text: prompt.system, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: prompt.user }],
  });

interface Read {
  readonly reply: PlannerReply;
  readonly tokens?: Readonly<Record<string, number>>;
}

const no = (reason: PlanningUnavailableReason): PlannerReply => ({ ok: false, reason });

const whyRefused = (status: number, body: string): PlanningUnavailableReason => {
  const error = Option.getOrNull(decodeRefusal(body))?.error;
  if (
    status === 402 ||
    error?.type === "billing_error" ||
    error?.details?.error_code === "enforced_spend_limit_reached" ||
    // An account without credit is told so in a plain 400, which has nothing else to go by.
    (status === 400 && /credit balance|usage limit/i.test(error?.message ?? ""))
  )
    return "credit_used_up";
  if (status === 401 || status === 403) return "key_refused";
  if (status === 429) return "rate_limited";
  if (status === 413) return "too_large";
  return status >= 500 ? "service_error" : "request_refused";
};

const readAnswer = (result: PostResult): Read => {
  if (result.kind !== "answered") return { reply: no(result.kind) };
  if (result.status !== 200) return { reply: no(whyRefused(result.status, result.body)) };
  const message = Option.getOrNull(decodeMessage(result.body));
  if (message === null) return { reply: no("bad_reply") };
  const { usage } = message;
  const tokens = {
    inputTokens: usage?.input_tokens ?? 0,
    cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage?.cache_creation_input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
  };
  if (message.stop_reason === "refusal") return { reply: no("model_refused"), tokens };
  const answers = message.content.flatMap((block) => Option.toArray(decodeToolUse(block)));
  const action =
    message.stop_reason === "tool_use" && answers.length === 1
      ? parsePlannerAction(toJson(answers[0]!.input.next))
      : null;
  return { reply: action === null ? no("bad_reply") : { ok: true, action }, tokens };
};

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const connect = yield* PlannerConnect;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const limits = yield* PlannerLimitsConfig;
  const context = yield* Effect.context<never>();

  /** Empty when there is none, it can't be read, or it has a character that no header can carry. */
  const readKey = secrets.get(PLANNER_KEY_SECRET).pipe(
    Effect.map((stored) => new TextDecoder().decode(Option.getOrUndefined(stored)).trim()),
    Effect.map((key) => (/^[!-~]+$/.test(key) ? key : "")),
    Effect.orElseSucceed(() => ""),
  );
  // A setting can only lower a limit. Anything but a plain number stops the planner, so that a slip
  // of the pen can't spend.
  const limitOf = (written: Option.Option<string>, standard: number) =>
    Option.match(written, {
      onNone: () => standard,
      onSome: (text) => (/^\d{1,9}$/.test(text.trim()) ? Math.min(Number(text), standard) : 0),
    });
  const perCall = limitOf(limits.perCall, DEFAULT_REQUESTS_PER_CALL);
  const perMonth = limitOf(limits.perMonth, DEFAULT_REQUESTS_PER_MONTH);

  const countPath = path.join(stateDir, "computer-planner-requests.json");
  const counting = yield* Semaphore.make(1);
  const lines = new Set<{ readonly drop: (reason: PlanningUnavailableReason) => void }>();

  const isOn = settings.getSettings.pipe(
    Effect.map(
      ({ director2 }) =>
        director2.voiceComputerPlanner && director2.voiceComputer && director2.voiceDirectorCall,
    ),
    Effect.orElseSucceed(() => false),
  );

  /** Counts requests before they are sent, so that none goes out uncounted. */
  const countInMonth = Effect.fnUntraced(
    function* (requests: number) {
      const month = DateTime.formatIsoDateUtc(yield* DateTime.now).slice(0, 7);
      const kept = (yield* fileSystem.exists(countPath))
        ? yield* fileSystem.readFileString(countPath).pipe(Effect.flatMap(decodeMonthCount))
        : { month, requests: 0 };
      const total = (kept.month === month ? kept.requests : 0) + requests;
      if (total > perMonth) return yield* Effect.fail("month_limit" as const);
      yield* writeFileStringAtomically({
        filePath: countPath,
        contents: toJson({ month, requests: total }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    },
    Effect.mapError((cause) => (cause === "month_limit" ? cause : ("count_unavailable" as const))),
  );

  /**
   * Fails when it takes too long. On a hung disk the work can't be interrupted, so it is left
   * behind instead of waited for, on a Stop too.
   */
  const inTime = <A>(work: Effect.Effect<A, PlanningUnavailableReason>) =>
    Effect.flatMap(Effect.forkDetach(work), (fiber) =>
      Fiber.join(fiber).pipe(
        Effect.timeoutOrElse({
          duration: ANSWER_WITHIN,
          orElse: () => Effect.fail("timeout" as const),
        }),
        Effect.onExit(() => Effect.sync(() => fiber.interruptUnsafe())),
      ),
    );

  const open: OpenPlannerLine = () => {
    const connection = makePlannerConnection(connect);
    const running = new Set<(reason: PlanningUnavailableReason) => void>();
    let closed = false;
    let usedInCall = 0;

    /** The key to ask with, read anew for every step. */
    const mayAsk = Effect.gen(function* () {
      if (!(yield* isOn)) return yield* Effect.fail("switched_off" as const);
      const key = yield* readKey;
      return key === "" ? yield* Effect.fail("no_key" as const) : key;
    });

    const allow = (requests: number) =>
      Effect.gen(function* () {
        const key = yield* mayAsk;
        if (usedInCall + requests > perCall) return yield* Effect.fail("call_limit" as const);
        yield* countInMonth(requests);
        usedInCall += requests;
        return key;
      }).pipe(counting.withPermits(1), inTime);

    const post = (key: string, body: string) =>
      connection.post({
        path: "/v1/messages",
        headers: {
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body,
        maxReplyBytes: MAX_REPLY_BYTES,
      });

    /** Only a lost connection is asked again, once, and that counts as a request of its own. */
    const postAgainIfLost = Effect.fnUntraced(function* (key: string, body: string) {
      const result = yield* post(key, body);
      if (result.kind !== "disconnected") return result;
      const again = yield* Effect.option(allow(1));
      return Option.isNone(again) ? result : yield* post(again.value, body);
    });

    const line: PlannerLine = {
      ask: ({ step, prompt }, signal) => {
        const ending = new AbortController();
        let endedBy: PlanningUnavailableReason = "cancelled";
        const end = (reason: PlanningUnavailableReason) => {
          if (ending.signal.aborted) return;
          endedBy = reason;
          ending.abort();
        };
        const stop = () => end("cancelled");
        if (closed || signal.aborted) stop();
        signal.addEventListener("abort", stop, { once: true });
        running.add(end);

        const run = <A>(effect: Effect.Effect<A>) =>
          Effect.runPromiseExitWith(context)(
            Effect.suspend(() => (ending.signal.aborted ? Effect.interrupt : effect)),
            { signal: ending.signal },
          );

        let body = "";
        const admitted = run(
          Effect.suspend(() => {
            body = requestBody(prompt);
            return Buffer.byteLength(body) > MAX_REQUEST_BYTES
              ? Effect.andThen(inTime(mayAsk), Effect.fail("too_large" as const))
              : allow(2);
          }).pipe(
            Effect.tapError((reason) =>
              Effect.logInfo("Computer planner sent nothing", { step, reason }),
            ),
            Effect.result,
          ),
        );

        const answer = async (slot: 1 | 2): Promise<PlannerReply> => {
          const admission = await admitted;
          if (Exit.isFailure(admission)) return no(ending.signal.aborted ? endedBy : "bad_reply");
          if (Result.isFailure(admission.value)) return no(admission.value.failure);
          const key = admission.value.success;
          let read: Read | null = null;
          const exit = await run(
            Effect.gen(function* () {
              const startedAt = yield* Clock.currentTimeMillis;
              yield* postAgainIfLost(key, body).pipe(
                Effect.timeoutOption(ANSWER_WITHIN),
                Effect.map((result) => {
                  read = Option.match(result, {
                    onNone: () => {
                      // It may be dead, and then the next step would wait on it as long.
                      if (!ending.signal.aborted) connection.replace();
                      return { reply: no("timeout") };
                    },
                    onSome: readAnswer,
                  });
                }),
                Effect.onExit(() =>
                  Effect.flatMap(Clock.currentTimeMillis, (now) =>
                    Effect.logInfo("Computer planner request", {
                      step,
                      slot,
                      ms: now - startedAt,
                      reason: read === null ? endedBy : read.reply.ok ? "ok" : read.reply.reason,
                      ...read?.tokens,
                    }),
                  ),
                ),
              );
              return read!.reply;
            }),
          );
          return Exit.isSuccess(exit)
            ? exit.value
            : no(ending.signal.aborted ? endedBy : "bad_reply");
        };

        const first = answer(1);
        const second = answer(2);
        void Promise.all([first, second]).then(() => {
          running.delete(end);
          signal.removeEventListener("abort", stop);
        });
        return { first, second, cancel: stop };
      },
      close: () => {
        closed = true;
        lines.delete(dropped);
        dropped.drop("cancelled");
      },
    };
    const dropped = {
      drop: (reason: PlanningUnavailableReason) => {
        for (const end of running) end(reason);
        connection.close();
      },
    };
    lines.add(dropped);

    void Effect.runPromiseExitWith(context)(
      mayAsk.pipe(
        Effect.map(() => {
          if (!closed) connection.warm();
        }),
      ),
    );
    return line;
  };

  const changes = yield* settings.subscribeChanges;
  yield* changes.pipe(
    Stream.runForEach(() =>
      isOn.pipe(
        Effect.map((on) => {
          if (!on) for (const line of lines) line.drop("switched_off");
        }),
      ),
    ),
    Effect.forkScoped,
  );
  yield* (
    secrets.onChange?.(PLANNER_KEY_SECRET, () => {
      for (const line of lines) line.drop("key_changed");
    }) ?? Effect.void
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const line of lines) line.drop("cancelled");
    }),
  );

  return ComputerPlannerModel.of({ open });
});

export const layer = Layer.effect(ComputerPlannerModel, make);
