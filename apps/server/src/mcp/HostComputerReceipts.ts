import * as NodeCrypto from "node:crypto";
import { HostComputerAction, type HostComputerResult } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const encodeKey = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeAction = Schema.encodeSync(Schema.fromJsonString(HostComputerAction));

type Refusal = Extract<HostComputerResult, { _tag: "refused" }>;
type Receipt = {
  readonly fingerprint: string;
  readonly computer: string;
  readonly movesFiles: boolean;
  readonly expiresAt: number;
  readonly outcome?: "done" | "unverified" | "unknown" | Refusal["reason"];
};

const retentionMs = 15 * 60_000;
/** Longer than any session runs, for when nothing tells that one ended. */
const sessionMaxMs = 12 * 60 * 60_000;

/** The desktop refused before it did anything, so a repeat could do no harm. */
const isNothingDone = (outcome: NonNullable<Receipt["outcome"]>) =>
  !["done", "unverified", "unknown", "human_in_control", "session_required"].includes(outcome);

const outcomeOf = (result: HostComputerResult | undefined): NonNullable<Receipt["outcome"]> => {
  if (!result) return "unknown";
  if (result._tag === "refused") {
    return result.reason === "not_available" && !result.nothingDone ? "unknown" : result.reason;
  }
  return result._tag === "acted" && !result.verified ? "unverified" : "done";
};

const MOVES_FILES: ReadonlySet<string> = new Set(["move_file", "trash_file", "undo_last"]);
/** For a repeat of a move that may have happened: a screenshot does not show where a file is. */
const LIST_FIRST = " List the folder first: the file may have moved already, or be in both places.";

/**
 * What became of each operation, so none runs twice. One that was done, or may have been, is kept
 * for as long as the session on its computer runs, and a while after.
 * Never retain caller keys, action payloads or desktop replies.
 */
export class HostComputerReceipts {
  private readonly entries = new Map<string, Receipt>();
  /** The session on each computer, or null once it ended. Missing when nothing was heard of one. */
  private readonly sessions = new Map<string, string | null>();
  private readonly secret: string;
  private readonly capacity: number;
  constructor(secret: string, capacity = 16_384) {
    this.secret = secret;
    this.capacity = capacity;
  }

  identify(
    environmentId: string,
    threadId: string,
    deviceId: string,
    operationId: string,
    action: HostComputerAction,
    askFirst = false,
  ) {
    const digest = (value: string) =>
      NodeCrypto.createHmac("sha256", this.secret).update(value).digest("hex");
    return {
      key: digest(encodeKey([environmentId, threadId, deviceId, operationId])),
      fingerprint: digest(`${askFirst ? "ask first " : ""}${encodeAction(action)}`),
      movesFiles: MOVES_FILES.has(action._tag),
    };
  }

  /** A computer runs one session at a time, so an earlier one there is over. */
  sessionStarted(computer: string, sessionId: string, now: number) {
    if (this.sessions.get(computer) === sessionId) return;
    this.release(computer, now);
    this.sessions.set(computer, sessionId);
  }

  sessionEnded(computer: string, sessionId: string, now: number) {
    const current = this.sessions.get(computer);
    if (current === null || (current !== undefined && current !== sessionId)) return;
    this.release(computer, now);
    this.sessions.set(computer, null);
  }

  private release(computer: string, now: number) {
    for (const [key, entry] of this.entries) {
      if (entry.computer !== computer || entry.expiresAt === Infinity) continue;
      this.entries.set(key, {
        ...entry,
        expiresAt: Math.min(entry.expiresAt, now + retentionMs),
      });
    }
  }

  check(key: string, fingerprint: string, now: number): HostComputerResult | undefined {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(id);
    }
    const prior = this.entries.get(key);
    if (!prior) {
      // Never evict a live receipt to make room for another action.
      if (this.entries.size < this.capacity) return undefined;
      return {
        _tag: "refused",
        reason: "busy",
        message: "Operation receipt storage is full. Nothing was sent. Try later.",
      };
    }
    if (prior.fingerprint !== fingerprint) {
      return {
        _tag: "refused",
        reason: "invalid_action",
        message: "This operationId already identifies a different action. Nothing was sent.",
      };
    }
    const listFirst = prior.movesFiles ? LIST_FIRST : "";
    switch (prior.outcome) {
      case undefined:
        return {
          _tag: "refused",
          reason: "busy",
          message: "This operation is still pending. It was not sent again.",
        };
      case "done":
        return {
          _tag: "done",
          note: "Already completed. No action repeated or previous output retained. Use a fresh observation to check the current state.",
        };
      case "unverified":
        // The same uncertain answer as the first time: it was done, and nobody saw it work.
        return {
          _tag: "acted",
          verified: false,
          note: `This was already done once and its result could not be confirmed. Nothing was repeated and no previous output is kept. Look at the current state before deciding what to do.${listFirst}`,
        };
      case "unknown":
        return {
          _tag: "refused",
          reason: "not_available",
          message: `The previous outcome is unknown. Nothing was repeated. Check session_status and take a fresh screenshot before deciding what to do.${listFirst}`,
        };
      // Control can change hands or end while an action is under way, so part of it may have happened.
      case "human_in_control":
      case "session_required":
        return {
          _tag: "refused",
          reason: prior.outcome,
          message: `This operation was previously refused or stopped part way. Nothing was repeated. Look at the current state before deciding what to do.${listFirst}`,
        };
      default:
        return {
          _tag: "refused",
          reason: prior.outcome,
          message: "This operation was previously refused. Nothing was repeated.",
        };
    }
  }

  /** `computer` is the name the session on it is started and ended by. */
  start(key: string, fingerprint: string, computer: string, movesFiles = false) {
    this.entries.set(key, { fingerprint, computer, movesFiles, expiresAt: Infinity });
  }

  finish(key: string, result: HostComputerResult | undefined, now: number) {
    const entry = this.entries.get(key);
    if (!entry) return;
    const outcome = outcomeOf(result);
    const isOver = isNothingDone(outcome) || this.sessions.get(entry.computer) === null;
    this.entries.set(key, {
      ...entry,
      expiresAt: now + (isOver ? retentionMs : sessionMaxMs),
      outcome,
    });
  }
}
