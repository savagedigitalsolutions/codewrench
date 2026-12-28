import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientError,
} from "effect/unstable/http";

import {
  extractLocalChatContent,
  readBoundedUtf8Body,
  type LocalCapacityOutcome,
} from "./LocalInferenceCapacity.ts";

/** A plain-text request to the model on this machine. Its answer is only ever words. */
export interface LocalTextInput {
  readonly system: string;
  readonly user: string;
  readonly maxTokens: number;
  /** `background` yields to calls: it takes the background slot, never the caller's lane. */
  readonly lane: "interactive" | "background";
  /** Lets background work use the servers calls answer on. Only while no call is open. */
  readonly borrow?: boolean;
  readonly timeout: Duration.Input;
}
export type LocalText = (input: LocalTextInput) => Effect.Effect<LocalCapacityOutcome<string>>;

/** A resolved loopback endpoint. Callers check the address before building one. */
export type LocalTextTarget =
  | { readonly format: "openai" | "ollama"; readonly url: string; readonly model: string }
  | {
      readonly format: "messages";
      readonly url: string;
      readonly model: string;
      readonly headers: Readonly<Record<string, string>>;
    };

const MessagesResponse = Schema.fromJsonString(
  Schema.Struct({
    stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
    content: Schema.Array(
      Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
    ),
  }),
);
const decodeMessages = Schema.decodeUnknownEffect(MessagesResponse);

const body = (target: LocalTextTarget, input: LocalTextInput) => {
  const chat = [
    { role: "system", content: input.system },
    { role: "user", content: input.user },
  ];
  switch (target.format) {
    case "messages":
      return {
        model: target.model,
        max_tokens: input.maxTokens,
        temperature: 0,
        system: input.system,
        messages: [{ role: "user", content: input.user }],
      };
    case "ollama":
      return {
        model: target.model,
        stream: false,
        think: false,
        options: { temperature: 0, num_predict: input.maxTokens },
        messages: chat,
      };
    case "openai":
      return {
        model: target.model,
        stream: false,
        temperature: 0,
        max_tokens: input.maxTokens,
        chat_template_kwargs: { enable_thinking: false },
        messages: chat,
      };
  }
};

/** Fails unless the endpoint returned a complete text answer, so a cut-off reply is never used. */
export const postLocalText = (
  http: HttpClient.HttpClient,
  target: LocalTextTarget,
  input: LocalTextInput,
): Effect.Effect<string, HttpClientError.HttpClientError | string | Error> =>
  Effect.gen(function* () {
    const request = yield* HttpClientRequest.post(target.url).pipe(
      HttpClientRequest.setHeaders(
        target.format === "messages"
          ? { ...target.headers, "anthropic-version": "2023-06-01" }
          : {},
      ),
      HttpClientRequest.bodyJson(body(target, input)),
      Effect.mapError(() => "invalid_prompt"),
    );
    const response = yield* HttpClient.withScope(http)
      .execute(request)
      .pipe(
        // A redirect would forward the prompt to another host.
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
          credentials: "omit",
        }),
      );
    if (response.status !== 200) return yield* Effect.fail("http_error");
    const raw = yield* readBoundedUtf8Body(response.stream);
    if (target.format !== "messages") {
      const content = extractLocalChatContent(raw, target.format)?.trim();
      return content ? content : yield* Effect.fail("invalid_response");
    }
    const decoded = yield* decodeMessages(raw).pipe(Effect.mapError(() => "invalid_response"));
    const content = decoded.content
      .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
      .join("")
      .trim();
    return content && decoded.stop_reason !== "max_tokens"
      ? content
      : yield* Effect.fail("invalid_response");
  }).pipe(Effect.scoped);
