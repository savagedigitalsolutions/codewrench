/**
 * ComputerActionLog - the append-only audit of what agents did on their computers
 * (`computer_actions`, the ComputerActions migration). Records names, coordinates and outcomes; a vault fill
 * records the secret's name and origin, never its value.
 *
 * @module ComputerActionLog
 */
import type { ComputerAction, ComputerActionResult } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { computerIdFor } from "./computerLayout.ts";

const MAX_TEXT = 500;

export interface ComputerActionRecord {
  readonly agentId: string;
  readonly threadId: string | null;
  /** A screen action's tag, or `vault_fill`, `file_put`, `file_get`, `start`, `stop`. */
  readonly action: string;
  readonly detail: Readonly<Record<string, unknown>>;
  /** `done`, `refused:<reason>` or `error:<reason>`. */
  readonly outcome: string;
  readonly frontmostApp?: string | undefined;
  readonly screenshotBase64?: string | undefined;
}

export class ComputerActionLog extends Context.Service<
  ComputerActionLog,
  {
    readonly record: (entry: ComputerActionRecord) => Effect.Effect<void>;
  }
>()("t3/computers/ComputerActionLog") {}

const encodeDetail = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** What an action did, for the log: everything but long typed text, which is cut. */
export const actionDetail = (action: ComputerAction): Record<string, unknown> => {
  const { _tag: _ignored, ...rest } = action;
  if ("text" in rest && typeof rest.text === "string" && rest.text.length > MAX_TEXT) {
    return { ...rest, text: `${rest.text.slice(0, MAX_TEXT)}…`, textLength: rest.text.length };
  }
  return rest;
};

export const actionOutcome = (result: ComputerActionResult): string =>
  result._tag === "done" ? "done" : `refused:${result.reason}`;

export const layer = Layer.effect(
  ComputerActionLog,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const crypto = yield* Crypto.Crypto;
    return {
      record: (entry) =>
        Effect.gen(function* () {
          const screenshotSha256 =
            entry.screenshotBase64 === undefined
              ? null
              : Encoding.encodeHex(
                  yield* crypto.digest(
                    "SHA-256",
                    Result.getOrElse(
                      Encoding.decodeBase64(entry.screenshotBase64),
                      () => new Uint8Array(),
                    ),
                  ),
                );
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          yield* sql`INSERT INTO computer_actions ${sql.insert({
            agent_id: entry.agentId,
            computer_id: computerIdFor(entry.agentId),
            thread_id: entry.threadId,
            action: entry.action,
            detail_json: encodeDetail(entry.detail),
            outcome: entry.outcome,
            frontmost_app: entry.frontmostApp ?? null,
            screenshot_sha256: screenshotSha256,
            created_at: createdAt,
          })}`;
        }).pipe(
          // The log never fails the action it records; a write error is reported, not thrown.
          Effect.catchCause((cause) =>
            Effect.logWarning("computer action log write failed", { cause }),
          ),
        ),
    };
  }),
);
