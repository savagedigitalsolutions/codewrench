// Counts what a one-off thread tidy would touch, without changing anything.
//
// Opens the state database READ-ONLY and writes three id lists for scripts/tidy-threads-apply.mjs:
//   archive-candidates.json            threads an agent or the system made that have gone quiet
//   inherited-pins-root-pinned.json    child threads holding a pin copied from a parent, root still pinned
//   inherited-pins-root-unpinned.json  the same, where the root thread is no longer pinned
//
//   node scripts/tidy-threads-report.mjs <path/to/statev2.sqlite> [--idle-days 7] [--out <dir>]
//
// A copied pin is recognised by its date: a thread cannot have been pinned before it existed, so a
// pin older than the thread itself came from the parent it was created from.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const DAY_MS = 24 * 60 * 60 * 1000;
const SAMPLE_SIZE = 20;
const ACTIVE_RUN_STATUSES = ["queued", "preparing", "starting", "running", "waiting"];

const fail = (message) => {
  console.error(`tidy-threads-report: ${message}`);
  process.exit(1);
};
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : (args[index + 1] ?? fail(`--${name} needs a value`));
};
const databasePath = args[0];
if (databasePath === undefined || databasePath.startsWith("--")) {
  fail("usage: <path/to/statev2.sqlite> [--idle-days 7] [--out <dir>]");
}
if (!NodeFS.existsSync(databasePath)) fail(`no database at ${databasePath}`);
const idleDays = Number(option("idle-days") ?? 7);
if (!Number.isInteger(idleDays) || idleDays < 1) fail("--idle-days must be a whole number of days");
const outDir = NodePath.resolve(option("out") ?? "tidy-threads-report");

const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
const hasColumn = (table, column) =>
  database
    .prepare(`SELECT name FROM pragma_table_info('${table}')`)
    .all()
    .some((row) => row.name === column);
const hasTable = (table) =>
  database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
  undefined;

// Threads a switched-on schedule works in. `run_thread_id` exists only after migration 102.
const scheduleThreadIds = new Set();
if (hasTable("scheduled_tasks")) {
  const columns = hasColumn("scheduled_tasks", "run_thread_id")
    ? "thread_id, run_thread_id"
    : "thread_id, NULL AS run_thread_id";
  for (const row of database
    .prepare(`SELECT ${columns} FROM scheduled_tasks WHERE enabled = 1`)
    .all()) {
    if (row.thread_id !== null) scheduleThreadIds.add(row.thread_id);
    if (row.run_thread_id !== null) scheduleThreadIds.add(row.run_thread_id);
  }
}

const threads = database
  .prepare(
    `SELECT t.thread_id AS id, t.title, t.created_at AS createdAt, t.updated_at AS updatedAt,
       json_extract(t.payload_json, '$.createdBy') AS createdBy,
       json_extract(t.payload_json, '$.archivedAt') AS archivedAt,
       json_extract(t.payload_json, '$.pinnedAt') AS pinnedAt,
       json_extract(t.payload_json, '$.lineage.parentThreadId') AS parentThreadId,
       json_extract(t.payload_json, '$.lineage.rootThreadId') AS rootThreadId,
       json_extract(t.payload_json, '$.pullRequests') AS pullRequestsJson,
       EXISTS (
         SELECT 1 FROM orchestration_v2_projection_runs run
         WHERE run.thread_id = t.thread_id
           AND run.status IN (${ACTIVE_RUN_STATUSES.map((status) => `'${status}'`).join(", ")})
       ) AS hasActiveRun,
       EXISTS (
         SELECT 1 FROM orchestration_v2_projection_runtime_requests request
         WHERE request.thread_id = t.thread_id AND request.status = 'pending'
       ) AS hasPendingRequest
     FROM orchestration_v2_projection_threads t
     WHERE t.deleted_at IS NULL`,
  )
  .all();
database.close();

/** An open pull request, or one whose state was never looked up, is work still in review. */
const hasOpenPullRequest = (json) => {
  if (json === null) return false;
  let links;
  try {
    links = JSON.parse(json);
  } catch {
    return true;
  }
  if (!Array.isArray(links)) return true;
  return links.some(
    (link) =>
      link?.source !== "stack-dismissed" &&
      (link?.snapshot == null || link.snapshot.state === "open"),
  );
};

const now = Date.now();
const byId = new Map(threads.map((thread) => [thread.id, thread]));
const sample = (thread) => ({
  title: thread.title,
  createdBy: thread.createdBy,
  lastActivity: thread.updatedAt,
});

const archiveCandidates = threads
  .filter(
    (thread) =>
      thread.archivedAt === null &&
      thread.createdBy !== "user" &&
      thread.pinnedAt === null &&
      Date.parse(thread.updatedAt) <= now - idleDays * DAY_MS &&
      thread.hasActiveRun === 0 &&
      thread.hasPendingRequest === 0 &&
      !scheduleThreadIds.has(thread.id) &&
      !hasOpenPullRequest(thread.pullRequestsJson),
  )
  .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt));

const inheritedPins = threads.filter(
  (thread) =>
    thread.archivedAt === null &&
    thread.pinnedAt !== null &&
    thread.parentThreadId !== null &&
    Date.parse(thread.pinnedAt) < Date.parse(thread.createdAt),
);
const rootOf = (thread) => byId.get(thread.rootThreadId) ?? null;
const rootStillPinned = (thread) => {
  const root = rootOf(thread);
  return root !== null && root.pinnedAt !== null && root.archivedAt === null;
};
const groupByRoot = (list) => {
  const counts = new Map();
  for (const thread of list) {
    const title = rootOf(thread)?.title ?? "(root thread deleted)";
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([rootTitle, count]) => ({ rootTitle, count }))
    .sort((left, right) => right.count - left.count);
};
const pinsRootPinned = inheritedPins.filter(rootStillPinned);
const pinsRootUnpinned = inheritedPins.filter((thread) => !rootStillPinned(thread));

NodeFS.mkdirSync(outDir, { recursive: true });
const write = (name, list) => {
  const file = NodePath.join(outDir, name);
  NodeFS.writeFileSync(
    file,
    `${JSON.stringify(
      list.map((thread) => thread.id),
      null,
      2,
    )}\n`,
  );
  return file;
};

const unarchived = threads.filter((thread) => thread.archivedAt === null);
console.log(
  JSON.stringify(
    {
      database: databasePath,
      generatedAt: new Date(now).toISOString(),
      unarchivedThreads: unarchived.length,
      pinnedThreads: unarchived.filter((thread) => thread.pinnedAt !== null).length,
      archiveCandidates: {
        idleDays,
        count: archiveCandidates.length,
        file: write("archive-candidates.json", archiveCandidates),
        sample: archiveCandidates.slice(0, SAMPLE_SIZE).map(sample),
      },
      inheritedPins: {
        count: inheritedPins.length,
        rootStillPinned: {
          count: pinsRootPinned.length,
          file: write("inherited-pins-root-pinned.json", pinsRootPinned),
          byRoot: groupByRoot(pinsRootPinned),
          sample: pinsRootPinned.slice(0, SAMPLE_SIZE).map(sample),
        },
        rootUnpinned: {
          count: pinsRootUnpinned.length,
          file: write("inherited-pins-root-unpinned.json", pinsRootUnpinned),
          byRoot: groupByRoot(pinsRootUnpinned),
          sample: pinsRootUnpinned.slice(0, SAMPLE_SIZE).map(sample),
        },
      },
    },
    null,
    2,
  ),
);
