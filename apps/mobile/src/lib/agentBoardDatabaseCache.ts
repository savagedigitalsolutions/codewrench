import { type EnvironmentId, WorkspaceAgent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as MobileDatabase from "../persistence/mobile-database";

const CACHE_KIND = "agent-board";
const CACHE_KEY = "board";
const CACHE_SCHEMA_VERSION = 1;

const StoredAgentBoard = Schema.Struct({
  schemaVersion: Schema.Literal(CACHE_SCHEMA_VERSION),
  environmentId: Schema.String,
  agents: Schema.Array(WorkspaceAgent),
  pendingCheckIns: Schema.Record(Schema.String, Schema.Number),
});
const decodeStoredAgentBoard = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredAgentBoard));
const encodeStoredAgentBoard = Schema.encodeEffect(Schema.fromJsonString(StoredAgentBoard));

/** One environment's saved board; the same shape as the board's live input. */
export interface CachedAgentBoard {
  readonly environmentId: EnvironmentId;
  readonly agents: ReadonlyArray<WorkspaceAgent>;
  readonly pendingCheckIns: Readonly<Record<string, number>>;
}

let database: MobileDatabase.MobileDatabase["Service"] | undefined;

/**
 * Like the favicon cache, a module singleton: the board atoms live outside any Effect runtime, so
 * the environment cache store hands over the database it already owns. Rows live in
 * `client_cache`, so clearing an environment's cache or removing it clears its board too.
 */
export function attachAgentBoardDatabase(service: MobileDatabase.MobileDatabase["Service"]) {
  database = service;
}

/**
 * What the board needs from an agent. The archived conversation and memories are dropped: the
 * board never shows them and they are the bulk of an agent's record.
 */
export function boardOnlyAgent(agent: WorkspaceAgent): WorkspaceAgent {
  return { ...agent, archive: null, memories: [] };
}

/** Every environment's last saved board. Rows that no longer decode are skipped. */
export async function loadCachedAgentBoards(): Promise<CachedAgentBoard[]> {
  if (!database) return [];
  const service = database;
  const payloads = await Effect.runPromise(
    service.listCache(CACHE_KIND).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>)),
  );
  const boards = await Promise.all(
    payloads.map((payload) =>
      Effect.runPromise(
        decodeStoredAgentBoard(payload).pipe(
          Effect.map((stored): CachedAgentBoard => ({
            environmentId: stored.environmentId as EnvironmentId,
            agents: stored.agents,
            pendingCheckIns: stored.pendingCheckIns,
          })),
          Effect.orElseSucceed(() => null),
        ),
      ),
    ),
  );
  return boards.filter((board): board is CachedAgentBoard => board !== null);
}

/** Saves one environment's board; a failed write only costs the next cold start its head start. */
export async function saveCachedAgentBoard(board: CachedAgentBoard): Promise<void> {
  if (!database) return;
  const service = database;
  await Effect.runPromise(
    encodeStoredAgentBoard({
      schemaVersion: CACHE_SCHEMA_VERSION,
      environmentId: board.environmentId,
      agents: board.agents.map(boardOnlyAgent),
      pendingCheckIns: board.pendingCheckIns,
    }).pipe(
      Effect.flatMap((payload) =>
        service.saveCache(
          board.environmentId,
          CACHE_KIND,
          CACHE_KEY,
          CACHE_SCHEMA_VERSION,
          payload,
        ),
      ),
      Effect.ignore,
    ),
  );
}
