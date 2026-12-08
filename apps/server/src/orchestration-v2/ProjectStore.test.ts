import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";

it.layer(ProjectStore.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory)))(
  "ProjectStoreV2",
  (it) => {
    it.effect("stores a model selection without options as JSON without an options key", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const projectId = ProjectId.make("project-null-options");
        const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
        yield* projects.apply({
          sequence: 1,
          eventId: EventId.make("event-null-options"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-03-24T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: "Null options project",
            workspaceRoot: "/tmp/project-null-options",
            defaultModelSelection: modelSelection,
            scripts: [],
            createdAt: "2026-03-24T00:00:00.000Z",
            updatedAt: "2026-03-24T00:00:00.000Z",
          },
        });

        const rows = yield* sql<{ readonly defaultModelSelection: string | null }>`
          SELECT default_model_selection_json AS "defaultModelSelection"
          FROM projection_projects
          WHERE project_id = ${projectId}
        `;
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        assert.strictEqual(rows[0]?.defaultModelSelection, JSON.stringify(modelSelection));
        assert.deepStrictEqual(
          Option.getOrNull(yield* projects.get(projectId))?.defaultModelSelection,
          modelSelection,
        );
      }),
    );

    it.effect("invalidates cached project reads across create, update, and delete events", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const projectId = ProjectId.make("project-cache-coherence");

        // Prime cache while project does not yet exist.
        assert.isTrue(Option.isNone(yield* projects.get(projectId)));
        assert.deepStrictEqual(yield* projects.list({ projectIds: [] }), []);

        yield* projects.apply({
          sequence: 10,
          eventId: EventId.make("event-cache-create"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-03-24T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: "Initial Title",
            workspaceRoot: "/tmp/project-cache-v1",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-03-24T00:00:00.000Z",
            updatedAt: "2026-03-24T00:00:00.000Z",
          },
        });

        assert.strictEqual(
          Option.getOrNull(yield* projects.get(projectId))?.title,
          "Initial Title",
        );
        assert.strictEqual(
          Option.getOrNull(yield* projects.findActiveByWorkspaceRoot("/tmp/project-cache-v1"))
            ?.projectId,
          projectId,
        );
        assert.strictEqual(
          Option.getOrNull(yield* projects.getShell(projectId))?.title,
          "Initial Title",
        );

        yield* projects.apply({
          sequence: 11,
          eventId: EventId.make("event-cache-update"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-03-24T00:01:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.meta-updated",
          payload: {
            projectId,
            title: "Updated Title",
            workspaceRoot: "/tmp/project-cache-v2",
            updatedAt: "2026-03-24T00:01:00.000Z",
          },
        });

        assert.strictEqual(
          Option.getOrNull(yield* projects.get(projectId))?.title,
          "Updated Title",
        );
        assert.isTrue(
          Option.isNone(yield* projects.findActiveByWorkspaceRoot("/tmp/project-cache-v1")),
        );
        assert.strictEqual(
          Option.getOrNull(yield* projects.findActiveByWorkspaceRoot("/tmp/project-cache-v2"))
            ?.projectId,
          projectId,
        );

        yield* projects.apply({
          sequence: 12,
          eventId: EventId.make("event-cache-delete"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-03-24T00:02:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.deleted",
          payload: {
            projectId,
            deletedAt: "2026-03-24T00:02:00.000Z",
          },
        });

        assert.isTrue(Option.isNone(yield* projects.get(projectId)));
        assert.isTrue(
          Option.isNone(yield* projects.findActiveByWorkspaceRoot("/tmp/project-cache-v2")),
        );
        assert.strictEqual(
          Option.getOrNull(yield* projects.get(projectId, { includeDeleted: true }))?.deletedAt,
          "2026-03-24T00:02:00.000Z",
        );
      }),
    );
  },
);
