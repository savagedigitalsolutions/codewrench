import {
  type ApplicationProjectEvent,
  IsoDateTime,
  ModelSelection,
  type OrchestrationProjectShell,
  ProjectIconOverride,
  ProjectId,
  ProjectScript,
  ThreadEnvMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

export class ProjectStoreV2Error extends Schema.TaggedError<ProjectStoreV2Error>()(
  "ProjectStoreV2Error",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project store operation '${this.operation}' failed.`;
  }
}

/** One row of `projection_projects`, the durable project read model. */
export const ProjectRow = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  workspaceRoot: Schema.String,
  defaultModelSelection: Schema.NullOr(ModelSelection),
  defaultThreadEnvMode: Schema.NullOr(ThreadEnvMode),
  autoPull: Schema.Boolean,
  goal: Schema.NullOr(Schema.String),
  instructions: Schema.NullOr(Schema.String),
  coordinatorThreadId: Schema.NullOr(ThreadId),
  pausedAt: Schema.NullOr(IsoDateTime),
  faviconPath: Schema.NullOr(Schema.String),
  projectIcon: Schema.NullOr(ProjectIconOverride),
  scripts: Schema.Array(ProjectScript),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectRow = typeof ProjectRow.Type;

const ProjectDbRow = Schema.Struct({
  ...ProjectRow.fields,
  defaultModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  autoPull: Schema.BooleanFromBit,
  projectIcon: Schema.NullOr(Schema.fromJsonString(ProjectIconOverride)),
  scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
});

/** Shell fields without workspace-derived enrichment such as repository identity. */
function toShell(row: ProjectRow): OrchestrationProjectShell {
  return {
    id: row.projectId,
    title: row.title,
    workspaceRoot: row.workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: row.defaultModelSelection,
    defaultThreadEnvMode: row.defaultThreadEnvMode,
    autoPull: row.autoPull,
    goal: row.goal,
    instructions: row.instructions,
    coordinatorThreadId: row.coordinatorThreadId,
    pausedAt: row.pausedAt,
    faviconPath: row.faviconPath,
    projectIcon: row.projectIcon,
    scripts: row.scripts,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class ProjectStoreV2 extends Context.Service<
  ProjectStoreV2,
  {
    /** Fold one committed project event into its row. Call inside the commit transaction. */
    readonly apply: (event: ApplicationProjectEvent) => Effect.Effect<void, ProjectStoreV2Error>;
    readonly get: (
      projectId: ProjectId,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<ProjectRow>, ProjectStoreV2Error>;
    readonly list: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
      readonly includeDeleted?: boolean;
    }) => Effect.Effect<ReadonlyArray<ProjectRow>, ProjectStoreV2Error>;
    /** Workspace roots match by exact string; callers normalize before asking. */
    readonly findActiveByWorkspaceRoot: (
      workspaceRoot: string,
    ) => Effect.Effect<Option.Option<ProjectRow>, ProjectStoreV2Error>;
    /** An active project's shell without enrichment such as repository identity. */
    readonly getShell: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectStoreV2Error>;
    /** Active project shells in creation order, without enrichment. */
    readonly listShells: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, ProjectStoreV2Error>;
  }
>()("t3/orchestration-v2/ProjectStore/ProjectStoreV2") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const encodeRow = Schema.encodeEffect(ProjectDbRow);

  const selectRows = SqlSchema.findAll({
    Request: Schema.Struct({
      projectId: Schema.optional(ProjectId),
      projectIds: Schema.optional(Schema.Array(ProjectId)),
      workspaceRoot: Schema.optional(Schema.String),
      includeDeleted: Schema.Boolean,
    }),
    Result: ProjectDbRow,
    execute: (request) => sql`
      SELECT
        project_id AS "projectId",
        title,
        workspace_root AS "workspaceRoot",
        default_model_selection_json AS "defaultModelSelection",
        default_thread_env_mode AS "defaultThreadEnvMode",
        auto_pull AS "autoPull",
        goal,
        instructions,
        coordinator_thread_id AS "coordinatorThreadId",
        paused_at AS "pausedAt",
        favicon_path AS "faviconPath",
        project_icon_json AS "projectIcon",
        scripts_json AS "scripts",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        deleted_at AS "deletedAt"
      FROM projection_projects
      WHERE ${sql.and([
        ...(request.includeDeleted ? [] : [sql`deleted_at IS NULL`]),
        ...(request.projectId === undefined ? [] : [sql`project_id = ${request.projectId}`]),
        ...(request.projectIds === undefined ? [] : [sql.in("project_id", request.projectIds)]),
        ...(request.workspaceRoot === undefined
          ? []
          : [sql`workspace_root = ${request.workspaceRoot}`]),
      ])}
      ORDER BY created_at ASC, project_id ASC
    `,
  });

  const upsertRow = (row: ProjectRow) =>
    encodeRow(row).pipe(
      Effect.flatMap(
        (encoded) => sql`
          INSERT INTO projection_projects (
            project_id,
            title,
            workspace_root,
            default_model_selection_json,
            default_thread_env_mode,
            auto_pull,
            goal,
            instructions,
            coordinator_thread_id,
            paused_at,
            favicon_path,
            project_icon_json,
            scripts_json,
            created_at,
            updated_at,
            deleted_at
          )
          VALUES (
            ${encoded.projectId},
            ${encoded.title},
            ${encoded.workspaceRoot},
            ${encoded.defaultModelSelection},
            ${encoded.defaultThreadEnvMode},
            ${encoded.autoPull},
            ${encoded.goal},
            ${encoded.instructions},
            ${encoded.coordinatorThreadId},
            ${encoded.pausedAt},
            ${encoded.faviconPath},
            ${encoded.projectIcon},
            ${encoded.scripts},
            ${encoded.createdAt},
            ${encoded.updatedAt},
            ${encoded.deletedAt}
          )
          ON CONFLICT (project_id)
          DO UPDATE SET
            title = excluded.title,
            workspace_root = excluded.workspace_root,
            default_model_selection_json = excluded.default_model_selection_json,
            default_thread_env_mode = excluded.default_thread_env_mode,
            auto_pull = excluded.auto_pull,
            goal = excluded.goal,
            instructions = excluded.instructions,
            coordinator_thread_id = excluded.coordinator_thread_id,
            paused_at = excluded.paused_at,
            favicon_path = excluded.favicon_path,
            project_icon_json = excluded.project_icon_json,
            scripts_json = excluded.scripts_json,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
        `,
      ),
    );

  const mapError =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError((cause) => new ProjectStoreV2Error({ operation, cause })));

  interface ProjectCache {
    readonly all: ReadonlyArray<ProjectRow>;
    readonly active: ReadonlyArray<ProjectRow>;
    readonly byId: ReadonlyMap<ProjectId, ProjectRow>;
    readonly activeByWorkspaceRoot: ReadonlyMap<string, ProjectRow>;
  }

  let cache: ProjectCache | null = null;
  let cacheGeneration = 0;

  const invalidateCache = () => {
    cache = null;
    cacheGeneration += 1;
  };

  const buildCache = (rows: ReadonlyArray<ProjectRow>): ProjectCache => {
    const active: Array<ProjectRow> = [];
    const byId = new Map<ProjectId, ProjectRow>();
    const activeByWorkspaceRoot = new Map<string, ProjectRow>();
    for (const row of rows) {
      byId.set(row.projectId, row);
      if (row.deletedAt === null) {
        active.push(row);
        if (!activeByWorkspaceRoot.has(row.workspaceRoot)) {
          activeByWorkspaceRoot.set(row.workspaceRoot, row);
        }
      }
    }
    return { all: rows, active, byId, activeByWorkspaceRoot };
  };

  const loadCache = (operation: string): Effect.Effect<ProjectCache, ProjectStoreV2Error> =>
    Effect.suspend(() => {
      if (cache !== null) {
        return Effect.succeed(cache);
      }
      const expectedGeneration = cacheGeneration;
      return selectRows({ includeDeleted: true }).pipe(
        Effect.map((rows) => {
          const built = buildCache(rows);
          if (cacheGeneration === expectedGeneration) {
            cache = built;
          }
          return built;
        }),
        mapError(operation),
      );
    });

  const get: ProjectStoreV2["Service"]["get"] = (projectId, options) =>
    loadCache("get").pipe(
      Effect.map((cached) => {
        const row = cached.byId.get(projectId);
        if (row === undefined || (options?.includeDeleted !== true && row.deletedAt !== null)) {
          return Option.none();
        }
        return Option.some(row);
      }),
    );

  const list: ProjectStoreV2["Service"]["list"] = (options) =>
    loadCache("list").pipe(
      Effect.map((cached) => {
        const base = options?.includeDeleted === true ? cached.all : cached.active;
        if (options?.projectIds === undefined) {
          return base;
        }
        if (options.projectIds.length === 0) {
          return [];
        }
        const allowed = new Set(options.projectIds);
        return base.filter((row) => allowed.has(row.projectId));
      }),
    );

  const findActiveByWorkspaceRoot: ProjectStoreV2["Service"]["findActiveByWorkspaceRoot"] = (
    workspaceRoot,
  ) =>
    loadCache("findActiveByWorkspaceRoot").pipe(
      Effect.map((cached) =>
        Option.fromUndefinedOr(cached.activeByWorkspaceRoot.get(workspaceRoot)),
      ),
    );

  const apply: ProjectStoreV2["Service"]["apply"] = Effect.fn("ProjectStoreV2.apply")(
    function* (event) {
      invalidateCache();
      return yield* Effect.gen(function* () {
        if (event.type === "project.created") {
          const payload = event.payload;
          return yield* upsertRow({
            projectId: payload.projectId,
            title: payload.title,
            workspaceRoot: payload.workspaceRoot,
            defaultModelSelection: payload.defaultModelSelection,
            defaultThreadEnvMode: payload.defaultThreadEnvMode ?? null,
            autoPull: false,
            goal: null,
            instructions: null,
            coordinatorThreadId: null,
            pausedAt: null,
            faviconPath: payload.faviconPath ?? null,
            projectIcon: payload.projectIcon ?? null,
            scripts: payload.scripts,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            deletedAt: null,
          }).pipe(mapError("apply"));
        }
        const existingRows = yield* selectRows({
          projectId: event.payload.projectId,
          includeDeleted: true,
        }).pipe(mapError("apply"));
        const row = existingRows[0];
        if (row === undefined) return;
        if (event.type === "project.deleted") {
          return yield* upsertRow({
            ...row,
            deletedAt: event.payload.deletedAt,
            updatedAt: event.payload.deletedAt,
          }).pipe(mapError("apply"));
        }
        const payload = event.payload;
        yield* upsertRow({
          ...row,
          ...(payload.title === undefined ? {} : { title: payload.title }),
          ...(payload.workspaceRoot === undefined ? {} : { workspaceRoot: payload.workspaceRoot }),
          ...(payload.defaultModelSelection === undefined
            ? {}
            : { defaultModelSelection: payload.defaultModelSelection }),
          ...(payload.defaultThreadEnvMode === undefined
            ? {}
            : { defaultThreadEnvMode: payload.defaultThreadEnvMode }),
          ...(payload.autoPull === undefined ? {} : { autoPull: payload.autoPull }),
          ...(payload.goal === undefined ? {} : { goal: payload.goal }),
          ...(payload.instructions === undefined ? {} : { instructions: payload.instructions }),
          ...(payload.coordinatorThreadId === undefined
            ? {}
            : { coordinatorThreadId: payload.coordinatorThreadId }),
          ...(payload.pausedAt === undefined ? {} : { pausedAt: payload.pausedAt }),
          ...(payload.faviconPath === undefined ? {} : { faviconPath: payload.faviconPath }),
          ...(payload.projectIcon === undefined ? {} : { projectIcon: payload.projectIcon }),
          ...(payload.scripts === undefined ? {} : { scripts: payload.scripts }),
          updatedAt: payload.updatedAt,
        }).pipe(mapError("apply"));
      }).pipe(Effect.ensuring(Effect.sync(invalidateCache)));
    },
  );

  return ProjectStoreV2.of({
    apply,
    get,
    list,
    findActiveByWorkspaceRoot,
    getShell: (projectId) => get(projectId).pipe(Effect.map(Option.map(toShell))),
    listShells: (options) =>
      list(options?.projectIds === undefined ? undefined : { projectIds: options.projectIds }).pipe(
        Effect.map((rows) => rows.map(toShell)),
      ),
  });
});

export const layer = Layer.effect(ProjectStoreV2, make);
