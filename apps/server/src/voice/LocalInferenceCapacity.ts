import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http";

export const LOCAL_CAPACITY_TIMEOUT: Duration.Input = "5 seconds";
export const MAX_LOCAL_REQUEST_BYTES = 32 * 1024;
export const MAX_LOCAL_RESPONSE_BYTES = 16 * 1024;
const MAX_LOCAL_PROMPT_CHARS = 8_000;

export type LocalCapacityFailureReason =
  | "invalid_config"
  | "invalid_prompt"
  | "busy"
  | "preempted"
  | "timeout"
  | "http_error"
  | "response_too_large"
  | "invalid_response"
  | "unavailable";

export type LocalCapacityOutcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly reason: LocalCapacityFailureReason };

export type DedicatedLaneState = "idle" | "warmup" | "interactive";
export type BackgroundLaneState = "idle" | "background";

export interface LocalCapacitySnapshot {
  readonly dedicated: DedicatedLaneState;
  readonly background: BackgroundLaneState;
}

export interface BackgroundLocalEndpoint {
  readonly url: string;
  readonly format: "openai" | "ollama";
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const JsonUnknown = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJsonOption = Schema.decodeUnknownOption(JsonUnknown);
const encodeUnknownJson = Schema.encodeUnknownEffect(JsonUnknown);

const parseLoopbackUrl = (raw: string): URL | null => {
  if (
    !raw ||
    !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(raw) ||
    /[\s\\?#@]/.test(raw) ||
    /(?:^|\/)\.\.(?:\/|$)/.test(raw) ||
    /%2e/i.test(raw)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) return null;
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  }
  const canonical = new URL(parsed.href);
  if (canonical.hostname === "localhost") {
    canonical.hostname = "127.0.0.1";
  }
  return canonical;
};

export const normalizeLoopbackBaseUrl = (value: string): string | null => {
  const parsed = parseLoopbackUrl(value);
  if (!parsed) return null;
  return parsed.href.replace(/\/+$/, "");
};

export const parseDedicatedChatUrl = (value: string): string | null => {
  const parsed = parseLoopbackUrl(value);
  if (!parsed) return null;
  const path = parsed.pathname.replace(/\/+$/, "");
  if (path !== "" && path !== "/v1" && path !== "/v1/chat/completions") return null;
  return new URL("/v1/chat/completions", parsed.origin).href;
};

export const parseBackgroundLocalUrl = (value: string): BackgroundLocalEndpoint | null => {
  const parsed = parseLoopbackUrl(value);
  if (!parsed) return null;
  const path = parsed.pathname.replace(/\/+$/, "");
  if (path === "/api/chat") {
    return { url: new URL("/api/chat", parsed.origin).href, format: "ollama" };
  }
  if (path === "" || path === "/v1" || path === "/v1/chat/completions") {
    return { url: new URL("/v1/chat/completions", parsed.origin).href, format: "openai" };
  }
  return null;
};

const loopbackPort = (value: string): string | null => {
  const parsed = parseLoopbackUrl(value);
  if (!parsed) return null;
  return parsed.port || (parsed.protocol === "https:" ? "443" : "80");
};

export const hasDistinctLoopbackEndpoint = (
  dedicatedUrl: string,
  backgroundUrl: string,
): boolean => {
  const left = loopbackPort(dedicatedUrl);
  const right = loopbackPort(backgroundUrl);
  return left !== null && right !== null && left !== right;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const readBoundedUtf8Body = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxBytes = MAX_LOCAL_RESPONSE_BYTES,
): Effect.Effect<string, "response_too_large" | "invalid_response" | "unavailable"> =>
  Effect.gen(function* () {
    const bytes = new Uint8Array(maxBytes);
    let size = 0;
    yield* Stream.runForEach(stream, (chunk) => {
      if (size + chunk.length > bytes.length) {
        return Effect.fail("response_too_large" as const);
      }
      bytes.set(chunk, size);
      size += chunk.length;
      return Effect.void;
    }).pipe(
      Effect.mapError((error) =>
        error === "response_too_large" ? ("response_too_large" as const) : ("unavailable" as const),
      ),
    );
    return yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)),
      catch: () => "invalid_response" as const,
    });
  });

export const extractLocalChatContent = (
  raw: string,
  format: "openai" | "ollama",
  options?: { readonly allowLengthFinish?: boolean },
): string | null => {
  const decoded = decodeUnknownJsonOption(raw);
  if (Option.isNone(decoded)) return null;
  const parsed = decoded.value;
  if (!isPlainObject(parsed) || "error" in parsed) return null;

  if (format === "ollama") {
    if (parsed.done !== true) return null;
    const doneReason = parsed.done_reason;
    const allowedReason =
      doneReason === "stop" || (options?.allowLengthFinish === true && doneReason === "length");
    if (!allowedReason) return null;
    if (!isPlainObject(parsed.message)) return null;
    if (parsed.message.tool_calls != null || parsed.message.function_call != null) return null;
    return typeof parsed.message.content === "string" ? parsed.message.content : null;
  }

  if (!Array.isArray(parsed.choices) || parsed.choices.length !== 1) return null;
  const choice = parsed.choices[0];
  if (!isPlainObject(choice)) return null;
  const finishReason = choice.finish_reason;
  const allowedFinish =
    finishReason === "stop" || (options?.allowLengthFinish === true && finishReason === "length");
  if (!allowedFinish) return null;
  if (!isPlainObject(choice.message)) return null;
  if (choice.message.tool_calls != null || choice.message.function_call != null) return null;
  return typeof choice.message.content === "string" ? choice.message.content : null;
};

type DedicatedSlot =
  | { readonly _tag: "idle" }
  | {
      readonly _tag: "warmup";
      readonly token: symbol;
      readonly ready: Deferred.Deferred<Fiber.Fiber<boolean, never>>;
      done: boolean;
    }
  | {
      readonly _tag: "interactive";
      readonly owner: symbol;
      drainingWarmToken: symbol | null;
    };

export interface TwoLaneLocalCapacity {
  readonly snapshot: () => LocalCapacitySnapshot;
  readonly runWarmup: <E>(
    effect: Effect.Effect<boolean, E>,
    timeout?: Duration.Input,
  ) => Effect.Effect<LocalCapacityOutcome<boolean>>;
  readonly runInteractive: <A, E>(
    effect: Effect.Effect<A, E>,
    timeout?: Duration.Input,
  ) => Effect.Effect<LocalCapacityOutcome<A>>;
  readonly runBackground: <A, E>(
    effect: Effect.Effect<A, E>,
    timeout?: Duration.Input,
  ) => Effect.Effect<LocalCapacityOutcome<A>>;
}

export const makeTwoLaneLocalCapacity = (): TwoLaneLocalCapacity => {
  let dedicated: DedicatedSlot = { _tag: "idle" };
  let backgroundBusy = false;

  const snapshot = (): LocalCapacitySnapshot => ({
    dedicated: dedicated._tag,
    background: backgroundBusy ? "background" : "idle",
  });

  const runWarmup: TwoLaneLocalCapacity["runWarmup"] = (effect, timeout = LOCAL_CAPACITY_TIMEOUT) =>
    Effect.suspend(() => {
      if (dedicated._tag !== "idle") {
        return Effect.succeed<LocalCapacityOutcome<boolean>>({ ok: false, reason: "busy" });
      }
      const token = Symbol("warmup");
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (dedicated._tag !== "idle") {
            return { ok: false, reason: "busy" } as const;
          }
          const ready = yield* Deferred.make<Fiber.Fiber<boolean, never>>();
          const warmSlot = { _tag: "warmup" as const, token, ready, done: false };
          dedicated = warmSlot;
          const finishWarm = Effect.sync(() => {
            warmSlot.done = true;
            if (dedicated._tag === "warmup" && dedicated.token === token) {
              dedicated = { _tag: "idle" };
            } else if (dedicated._tag === "interactive" && dedicated.drainingWarmToken === token) {
              dedicated = { _tag: "idle" };
            }
          });
          const task = effect.pipe(
            Effect.timeout(timeout),
            Effect.orElseSucceed(() => false),
            Effect.ensuring(finishWarm),
          );
          const fiber = yield* Effect.forkChild(task);
          yield* Deferred.succeed(ready, fiber);
          const exit = yield* restore(Fiber.await(fiber)).pipe(
            Effect.onInterrupt(() =>
              Fiber.interrupt(fiber).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    if (dedicated._tag === "warmup" && dedicated.token === token) {
                      dedicated = { _tag: "idle" };
                    }
                  }),
                ),
              ),
            ),
          );
          if (exit._tag === "Success") {
            return exit.value
              ? ({ ok: true, value: true } as const)
              : ({ ok: false, reason: "unavailable" } as const);
          }
          return { ok: false, reason: "preempted" } as const;
        }),
      );
    });

  const runInteractive: TwoLaneLocalCapacity["runInteractive"] = <A, E>(
    effect: Effect.Effect<A, E>,
    timeout: Duration.Input = LOCAL_CAPACITY_TIMEOUT,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (dedicated._tag === "interactive") {
          return { ok: false, reason: "busy" } as LocalCapacityOutcome<A>;
        }
        const priorWarm = dedicated._tag === "warmup" ? dedicated : null;
        const owner = Symbol("interactive");
        dedicated = { _tag: "interactive", owner, drainingWarmToken: null };

        let warmFiber: Fiber.Fiber<boolean, never> | null = null;
        if (priorWarm) {
          warmFiber = yield* Deferred.await(priorWarm.ready);
          yield* Effect.forkDetach(Fiber.interrupt(warmFiber));
        }

        return yield* restore(
          Effect.gen(function* () {
            if (warmFiber) {
              yield* Fiber.await(warmFiber);
            }
            const value = yield* effect;
            return { ok: true, value } as LocalCapacityOutcome<A>;
          }).pipe(
            Effect.timeout(timeout),
            Effect.catch((error) =>
              Effect.succeed<LocalCapacityOutcome<A>>({
                ok: false,
                reason:
                  isPlainObject(error) && error._tag === "TimeoutError" ? "timeout" : "unavailable",
              }),
            ),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (dedicated._tag !== "interactive" || dedicated.owner !== owner) {
                return;
              }
              if (!priorWarm || priorWarm.done) {
                dedicated = { _tag: "idle" };
              } else {
                // Keep the dedicated single-slot lane reserved until the interrupted warmup
                // fiber runs its ensuring finalizer so no overlapping turn can dispatch.
                dedicated.drainingWarmToken = priorWarm.token;
              }
            }),
          ),
        );
      }),
    );

  const runBackground: TwoLaneLocalCapacity["runBackground"] = <A, E>(
    effect: Effect.Effect<A, E>,
    timeout: Duration.Input = LOCAL_CAPACITY_TIMEOUT,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (backgroundBusy) {
          return { ok: false, reason: "busy" } as LocalCapacityOutcome<A>;
        }
        backgroundBusy = true;
        return yield* restore(
          effect.pipe(
            Effect.map((value): LocalCapacityOutcome<A> => ({ ok: true, value })),
            Effect.timeout(timeout),
            Effect.catch((error) =>
              Effect.succeed<LocalCapacityOutcome<A>>({
                ok: false,
                reason:
                  isPlainObject(error) && error._tag === "TimeoutError" ? "timeout" : "unavailable",
              }),
            ),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              backgroundBusy = false;
            }),
          ),
        );
      }),
    );

  return { snapshot, runWarmup, runInteractive, runBackground };
};

export const executeBackgroundLocalChat = (
  http: HttpClient.HttpClient,
  endpoint: BackgroundLocalEndpoint,
  model: string,
  prompt: string,
): Effect.Effect<LocalCapacityOutcome<string>> =>
  Effect.gen(function* () {
    const cleanModel = model.trim();
    if (!cleanModel || cleanModel.length > 256) {
      return { ok: false, reason: "invalid_config" } as const;
    }
    const trimmed = prompt.trim();
    if (!trimmed || trimmed.length > MAX_LOCAL_PROMPT_CHARS) {
      return { ok: false, reason: "invalid_prompt" } as const;
    }
    const payload =
      endpoint.format === "ollama"
        ? {
            model: cleanModel,
            stream: false,
            think: false,
            options: { temperature: 0, num_predict: 128 },
            messages: [{ role: "user", content: trimmed }],
          }
        : {
            model: cleanModel,
            stream: false,
            cache_prompt: true,
            temperature: 0,
            max_tokens: 128,
            chat_template_kwargs: { enable_thinking: false },
            messages: [{ role: "user", content: trimmed }],
          };
    const encoded = yield* encodeUnknownJson(payload).pipe(
      Effect.mapError(() => "invalid_prompt" as const),
    );
    if (Buffer.byteLength(encoded) > MAX_LOCAL_REQUEST_BYTES) {
      return { ok: false, reason: "invalid_prompt" } as const;
    }
    const request = HttpClientRequest.post(endpoint.url).pipe(
      HttpClientRequest.bodyText(encoded, "application/json"),
    );
    const response = yield* HttpClient.withScope(http)
      .execute(request)
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
          credentials: "omit",
        }),
        Effect.mapError(() => "unavailable" as const),
      );
    if (response.status === 429 || response.status === 503) {
      return { ok: false, reason: "busy" } as const;
    }
    if (response.status !== 200) {
      return { ok: false, reason: "http_error" } as const;
    }
    const body = yield* readBoundedUtf8Body(response.stream, MAX_LOCAL_RESPONSE_BYTES);
    const content = extractLocalChatContent(body, endpoint.format);
    if (content === null || !content.trim()) {
      return { ok: false, reason: "invalid_response" } as const;
    }
    return { ok: true, value: content.trim() } as const;
  }).pipe(
    Effect.scoped,
    Effect.catch((reason) =>
      Effect.succeed<LocalCapacityOutcome<string>>({
        ok: false,
        reason:
          reason === "response_too_large" ||
          reason === "invalid_response" ||
          reason === "invalid_prompt"
            ? reason
            : "unavailable",
      }),
    ),
  );
