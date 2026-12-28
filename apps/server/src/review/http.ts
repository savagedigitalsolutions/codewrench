import { AuthReviewWriteScope, EnvironmentHttpApi } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as ThreadChanges from "./ThreadChanges.ts";

export const reviewHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "review",
  Effect.fnUntraced(function* (handlers) {
    const changes = yield* ThreadChanges.ThreadChanges;
    return handlers.handle(
      "threadChanges",
      Effect.fn("environment.review.threadChanges")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        // The same permission as the WebSocket diff preview.
        yield* requireEnvironmentScope(AuthReviewWriteScope);
        return yield* changes.read(args.params.threadId).pipe(
          Effect.catchTags({
            ThreadChangesNotFoundError: () => failEnvironmentNotFound("thread_not_found"),
            ThreadChangesLookupError: (error) => failEnvironmentInternal("internal_error", error),
          }),
        );
      }),
    );
  }),
);
