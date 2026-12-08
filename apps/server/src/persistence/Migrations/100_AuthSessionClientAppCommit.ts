import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// The commit a client's build was made from, refreshed on every WebSocket connect next to
// client_app_version. Apps all reported the package version ("0.0.45"), which cannot tell a Mac
// built last week from one built today (2026-11-03). Nullable: old clients never report it.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(auth_sessions)
  `;

  if (!columns.some((column) => column.name === "client_app_commit")) {
    yield* sql`
      ALTER TABLE auth_sessions
      ADD COLUMN client_app_commit TEXT
    `;
  }
});
