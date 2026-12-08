import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const isNativeSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));
const decodeSessionMetadata = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ cwd: Schema.String })),
);

// CortexStepType.CORTEX_STEP_TYPE_RUN_COMMAND = 21
// CortexStepStatus.CORTEX_STEP_STATUS_RUNNING = 2
const ANTIGRAVITY_RUN_COMMAND_STEP_TYPE = 21;
const ANTIGRAVITY_STEP_STATUS_RUNNING = 2;

export interface AntigravityOrphanedBackgroundCommandStep {
  readonly stepIndex: number;
}

/**
 * Read-only inspection of a saved Antigravity conversation database before a
 * cold `session/resume`.
 *
 * Antigravity's local harness persists backgrounded `run_command` steps with
 * `status = 2` (RUNNING) and non-null `task_details`. If the process is killed
 * before that command exits, the step remains `status = 2` on disk and
 * rehydrates into the background-task accumulator on resume, preventing
 * `STATE_FULLY_IDLE` (and therefore ACP `session/prompt` completion) on future
 * turns that run background commands.
 *
 * Only call when no live `agy_acp_server` process owns `sessionId`. Fails open
 * (`undefined`) if the file is missing, locked, or uses a different schema.
 */
export const findAntigravityOrphanedBackgroundCommandStep = Effect.fn(
  "findAntigravityOrphanedBackgroundCommandStep",
)(
  function* (input: { readonly profileDirectory: string; readonly sessionId: string }) {
    if (!isNativeSessionId(input.sessionId)) {
      return undefined;
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dbPath = path.join(
      input.profileDirectory,
      "antigravity-acp",
      "conversations",
      `${input.sessionId}.db`,
    );
    if (!(yield* fs.exists(dbPath))) {
      return undefined;
    }
    return yield* Effect.try((): AntigravityOrphanedBackgroundCommandStep | undefined => {
      let db: NodeSqlite.DatabaseSync | undefined;
      try {
        db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        db.exec("PRAGMA busy_timeout = 100");
        const row = db
          .prepare(
            `SELECT idx FROM steps
             WHERE step_type = ? AND status = ? AND task_details IS NOT NULL
             ORDER BY idx ASC
             LIMIT 1`,
          )
          .get(ANTIGRAVITY_RUN_COMMAND_STEP_TYPE, ANTIGRAVITY_STEP_STATUS_RUNNING) as
          | { readonly idx?: unknown }
          | undefined;
        return typeof row?.idx === "number" ? { stepIndex: row.idx } : undefined;
      } finally {
        db?.close();
      }
    });
  },
  Effect.catch((cause) =>
    Effect.logDebug("Could not inspect Antigravity conversation database before resume.", {
      cause,
    }).pipe(Effect.as(undefined)),
  ),
);

/** Call after the process closes. The unique temporary cwd proves which session we own. */
export const removeAntigravitySessionFiles = Effect.fn("removeAntigravitySessionFiles")(
  function* (input: {
    readonly profileDirectory: string;
    readonly sessionId: string | undefined;
    readonly cwd: string;
  }) {
    if (input.sessionId === undefined || !isNativeSessionId(input.sessionId)) {
      return;
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const acpDirectory = path.join(input.profileDirectory, "antigravity-acp");
    const base = path.join(acpDirectory, "conversations", input.sessionId);
    if (!(yield* fs.exists(`${base}.meta`))) {
      return;
    }
    const metadata = yield* fs
      .readFileString(`${base}.meta`)
      .pipe(Effect.flatMap(decodeSessionMetadata));
    if (metadata.cwd !== input.cwd) {
      return;
    }
    for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]) {
      yield* fs.remove(`${base}${suffix}`, { force: true });
    }
    yield* fs.remove(path.join(acpDirectory, "brain", input.sessionId), {
      recursive: true,
      force: true,
    });
  },
  Effect.catch(() => Effect.logWarning("Could not remove temporary Antigravity session files.")),
);

/**
 * Removes every per-process runtime temp directory under an instance's root.
 * Call once when the driver starts, before it launches any process, so a
 * previous server that was killed mid-session cannot leave unpacked runtimes
 * behind. Only T3-owned directories are touched. The system temp directory
 * belongs to other programs and Windows does not lock data files, so sweeping
 * it could gut a live extraction.
 */
export const removeAntigravityRuntimeTempDirs = Effect.fn("removeAntigravityRuntimeTempDirs")(
  function* (tempDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(tempDirectory, { recursive: true, force: true });
  },
  Effect.catch(() =>
    Effect.logWarning("Could not remove leftover Antigravity runtime temp files."),
  ),
);
