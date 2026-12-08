import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { boundedPolishContext, type PolishMessage } from "./polishSafety.ts";
export class PolishContextError extends Schema.TaggedError<PolishContextError>()(
  "PolishContextError",
  { cause: Schema.Defect() },
) {}
export class DictationPolishContext extends Context.Service<
  DictationPolishContext,
  {
    readonly read: (
      threadId: ThreadId,
    ) => Effect.Effect<readonly PolishMessage[], PolishContextError>;
  }
>()("t3/voice/DictationPolishContext") {}
const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  return DictationPolishContext.of({
    read: (threadId) =>
      threads.getThreadSnapshotWindow(threadId, { rowLimit: 100, userTurnLimit: 4 }).pipe(
        Effect.map(({ projection }) =>
          boundedPolishContext(
            projection.visibleTurnItems.flatMap(({ item }): PolishMessage[] =>
              item.type === "user_message"
                ? [{ role: "user", text: item.text }]
                : item.type === "assistant_message"
                  ? [{ role: "assistant", text: item.text }]
                  : [],
            ),
          ),
        ),
        Effect.mapError((cause) => new PolishContextError({ cause })),
      ),
  });
});
export const layer = Layer.effect(DictationPolishContext, make);
