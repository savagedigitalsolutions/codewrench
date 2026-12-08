import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { findAntigravityOrphanedBackgroundCommandStep } from "./AntigravitySessionFiles.ts";

const VALID_SESSION_ID = "a103d954-baad-40dc-b5ef-e1e82f49e187";

const createConversationDb = Effect.fn("createConversationDb")(function* (
  profileDirectory: string,
  sessionId: string,
  rows: ReadonlyArray<{
    readonly idx: number;
    readonly stepType: number;
    readonly status: number;
    readonly taskDetails: Uint8Array | null;
  }>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const conversationsDir = path.join(profileDirectory, "antigravity-acp", "conversations");
  yield* fs.makeDirectory(conversationsDir, { recursive: true });
  const dbPath = path.join(conversationsDir, `${sessionId}.db`);
  yield* Effect.sync(() => {
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      db.exec(
        "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, task_details BLOB)",
      );
      const insert = db.prepare(
        "INSERT INTO steps (idx, step_type, status, task_details) VALUES (?, ?, ?, ?)",
      );
      for (const row of rows) {
        insert.run(row.idx, row.stepType, row.status, row.taskDetails);
      }
    } finally {
      db.close();
    }
  });
  return dbPath;
});

describe("AntigravitySessionFiles.findAntigravityOrphanedBackgroundCommandStep", () => {
  it.effect("detects an orphaned running RUN_COMMAND step with non-null task_details", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-db-" });
      yield* createConversationDb(profileDirectory, VALID_SESSION_ID, [
        { idx: 10, stepType: 21, status: 3, taskDetails: new Uint8Array([1, 2, 3]) },
        { idx: 1377, stepType: 21, status: 2, taskDetails: new Uint8Array([4, 5, 6]) },
        { idx: 1400, stepType: 21, status: 2, taskDetails: new Uint8Array([7, 8, 9]) },
      ]);

      const found = yield* findAntigravityOrphanedBackgroundCommandStep({
        profileDirectory,
        sessionId: VALID_SESSION_ID,
      });
      assert.deepEqual(found, { stepIndex: 1377 });
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("ignores completed commands, non-background steps, and other step types", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-db-" });
      yield* createConversationDb(profileDirectory, VALID_SESSION_ID, [
        { idx: 1, stepType: 21, status: 3, taskDetails: new Uint8Array([1, 2]) },
        { idx: 2, stepType: 21, status: 2, taskDetails: null },
        { idx: 3, stepType: 15, status: 2, taskDetails: new Uint8Array([3, 4]) },
      ]);

      const found = yield* findAntigravityOrphanedBackgroundCommandStep({
        profileDirectory,
        sessionId: VALID_SESSION_ID,
      });
      assert.isUndefined(found);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("fails open when the database is missing, invalid, or uses another schema", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-db-" });

      // Missing file
      assert.isUndefined(
        yield* findAntigravityOrphanedBackgroundCommandStep({
          profileDirectory,
          sessionId: VALID_SESSION_ID,
        }),
      );

      // Non-UUID / traversal session ID
      assert.isUndefined(
        yield* findAntigravityOrphanedBackgroundCommandStep({
          profileDirectory,
          sessionId: "../escape",
        }),
      );

      // Corrupt non-SQLite file
      const conversationsDir = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversationsDir, { recursive: true });
      const dbPath = path.join(conversationsDir, `${VALID_SESSION_ID}.db`);
      yield* fs.writeFileString(dbPath, "not a sqlite file");
      assert.isUndefined(
        yield* findAntigravityOrphanedBackgroundCommandStep({
          profileDirectory,
          sessionId: VALID_SESSION_ID,
        }),
      );

      // SQLite DB with unexpected schema (no steps table)
      yield* fs.remove(dbPath, { force: true });
      yield* Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(dbPath);
        try {
          db.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
        } finally {
          db.close();
        }
      });
      assert.isUndefined(
        yield* findAntigravityOrphanedBackgroundCommandStep({
          profileDirectory,
          sessionId: VALID_SESSION_ID,
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
