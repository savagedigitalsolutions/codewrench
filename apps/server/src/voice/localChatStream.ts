import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http";

// Each word arrives wrapped in a few hundred bytes of framing.
const MAX_STREAM_BYTES = 256 * 1024;

export interface LocalChatTarget {
  readonly http: HttpClient.HttpClient;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly model: string;
}

const ChatPiece = Schema.fromJsonString(
  Schema.Struct({
    choices: Schema.Array(
      Schema.Struct({
        delta: Schema.optional(
          Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) }),
        ),
        finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  }),
);
const decodeChatPiece = Schema.decodeUnknownOption(ChatPiece);

export interface LocalChatOutcome {
  /** The service refused the request, so asking again soon is pointless. */
  readonly refused: boolean;
  /** True only when the model stopped by itself: nothing was cut short. */
  readonly complete: boolean;
  /** What a refusal came with, which tells a wrong key from a busy server. */
  readonly status?: number;
}

/**
 * Asks a local chat model and hands over its words as they are produced. Interrupting this closes
 * the connection, which is what stops the model.
 */
export const streamLocalChat = <E, R>(
  target: LocalChatTarget,
  body: Readonly<Record<string, unknown>>,
  onText: (piece: string) => Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    const request = yield* HttpClientRequest.post(target.url).pipe(
      HttpClientRequest.setHeaders(target.headers),
      HttpClientRequest.bodyJson({
        ...body,
        model: target.model,
        stream: true,
        cache_prompt: true,
        chat_template_kwargs: { enable_thinking: false },
      }),
    );
    // A redirect would forward the whole prompt to another host.
    const response = yield* HttpClient.withScope(target.http)
      .execute(request)
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
          credentials: "omit",
        }),
      );
    if (response.status !== 200) return { refused: true, complete: false, status: response.status };
    let bytes = 0;
    let complete = false;
    yield* response.stream.pipe(
      Stream.takeWhile((piece) => (bytes += piece.byteLength) <= MAX_STREAM_BYTES),
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line.startsWith("data:")),
      Stream.map((line) => line.slice(5).trim()),
      Stream.takeWhile((data) => data !== "[DONE]"),
      Stream.runForEach((data) => {
        const choice = Option.getOrUndefined(decodeChatPiece(data))?.choices[0];
        if (choice?.finish_reason) complete = choice.finish_reason === "stop";
        return choice?.delta?.content ? onText(choice.delta.content) : Effect.void;
      }),
    );
    return { refused: false, complete };
  }).pipe(Effect.scoped);
