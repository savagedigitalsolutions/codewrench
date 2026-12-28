import { AuthOrchestrationReadScope, EnvironmentHttpApi } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as DirectorStore from "./DirectorStore.ts";

/** Reads only: every change to the board stays on the WebSocket's `director.command`. */
export const directorHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "director",
  Effect.fnUntraced(function* (handlers) {
    const store = yield* DirectorStore.DirectorStore;
    return handlers
      .handle(
        "board",
        Effect.fn("environment.director.board")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* store.board.pipe(
            Effect.catchTags({
              DirectorBoardError: (error) => failEnvironmentInternal("director_read_failed", error),
            }),
          );
        }),
      )
      .handle(
        "events",
        Effect.fn("environment.director.events")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* store.eventsPage(args.query).pipe(
            Effect.catchTags({
              DirectorBoardError: (error) => failEnvironmentInternal("director_read_failed", error),
            }),
          );
        }),
      );
  }),
);
