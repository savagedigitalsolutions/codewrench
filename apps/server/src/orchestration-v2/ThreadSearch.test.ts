import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Actor,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Statement from "effect/unstable/sql/Statement";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";

const TestLayer = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer,
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistenceMemory));

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const thread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: {
    readonly title?: string;
    readonly branch?: string | null;
    readonly createdBy?: OrchestrationV2Actor;
    readonly relationshipToParent?: "subagent" | null;
    readonly parentThreadId?: ThreadId | null;
    readonly updatedAt?: DateTime.Utc;
    readonly archivedAt?: DateTime.Utc;
    readonly deletedAt?: DateTime.Utc;
  } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: overrides.updatedAt ?? at(0),
  payload: {
    createdBy: overrides.createdBy ?? "user",
    creationSource: overrides.createdBy === "agent" ? "mcp" : "web",
    id: threadId,
    projectId,
    title: overrides.title ?? threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: overrides.branch ?? null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: overrides.parentThreadId ?? null,
      relationshipToParent: overrides.relationshipToParent ?? null,
      rootThreadId: overrides.parentThreadId ?? threadId,
    },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: overrides.updatedAt ?? at(0),
    archivedAt: overrides.archivedAt ?? null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: overrides.deletedAt ?? null,
  },
});

const message = (
  threadId: ThreadId,
  id: string,
  role: "user" | "assistant" | "system",
  text: string,
  options: { readonly minute?: number; readonly streaming?: boolean } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${id}`),
  type: "message.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(options.minute ?? 1),
  payload: {
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    id: MessageId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: options.streaming ?? false,
    createdAt: at(options.minute ?? 1),
    updatedAt: at(options.minute ?? 1),
  },
});

it.layer(TestLayer)("ThreadSearch", (it) => {
  it.effect("returns one finished user or assistant match per eligible thread", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search");
      const deletedProject = ProjectId.make("project:search-deleted");
      yield* createProject(project);
      yield* createProject(deletedProject);
      yield* Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
        projects.apply({
          sequence: 0,
          eventId: EventId.make("deleted:project"),
          aggregateKind: "project",
          aggregateId: deletedProject,
          occurredAt: DateTime.formatIso(at(2)),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.deleted",
          payload: { projectId: deletedProject, deletedAt: DateTime.formatIso(at(2)) },
        }),
      );

      const both = ThreadId.make("thread:both");
      const assistantOnly = ThreadId.make("thread:assistant");
      const archivedUser = ThreadId.make("thread:archived");
      const archivedAgent = ThreadId.make("thread:archived-agent");
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        thread(both, project),
        message(both, "both-assistant", "assistant", "needle from the answer", { minute: 3 }),
        message(both, "both-user-old", "user", "older needle question", { minute: 1 }),
        message(both, "both-user-new", "user", "newer needle question", { minute: 2 }),
        thread(assistantOnly, project),
        message(assistantOnly, "assistant-only", "assistant", "needle in an answer"),
        message(assistantOnly, "assistant-streaming", "user", "needle still typing", {
          streaming: true,
        }),
        message(assistantOnly, "assistant-system", "system", "needle system prompt"),
        thread(archivedUser, project, { archivedAt: at(1) }),
        message(archivedUser, "archived", "user", "needle archived"),
        thread(archivedAgent, project, { createdBy: "agent", archivedAt: at(1) }),
        message(archivedAgent, "archived-agent", "user", "needle archived agent"),
        thread(ThreadId.make("thread:deleted"), project, { deletedAt: at(1) }),
        message(ThreadId.make("thread:deleted"), "deleted", "user", "needle deleted"),
        thread(ThreadId.make("thread:orphaned"), deletedProject),
        message(ThreadId.make("thread:orphaned"), "orphaned", "user", "needle orphaned"),
      ];
      yield* Effect.forEach(events, projections.apply, { discard: true });

      const result = yield* search.search({ query: "NEEDLE", limit: 20 });
      assert.deepEqual(
        result.matches.map((match) => [match.threadId, match.source, match.snippet]),
        [
          [both, "user", "newer needle question"],
          [assistantOnly, "assistant", "needle in an answer"],
          [archivedUser, "user", "needle archived"],
        ],
      );
      assert.lengthOf((yield* search.search({ query: "needle", limit: 1 })).matches, 1);
      // LIKE wildcards in the query match literally.
      assert.deepEqual((yield* search.search({ query: "ne%le" })).matches, []);
      assert.deepEqual((yield* search.search({ query: "   " })).matches, []);
    }),
  );

  it.effect("matches titles and branches and ranks title/branch > user > assistant", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:title-branch");
      yield* createProject(project);

      const titleMatch = ThreadId.make("thread:title-match");
      const branchMatch = ThreadId.make("thread:branch-match");
      const userMatch = ThreadId.make("thread:user-match");
      const assistantMatch = ThreadId.make("thread:assistant-match");
      yield* Effect.forEach(
        [
          thread(titleMatch, project, {
            title: "Plan quasar rollout",
            updatedAt: at(10),
          }),
          message(titleMatch, "tb-title-msg", "user", "quasar in a message too", { minute: 10 }),
          thread(branchMatch, project, {
            title: "Refactor checkout",
            branch: "feat/quasar-migration",
            updatedAt: at(5),
          }),
          thread(userMatch, project, { title: "General chat", updatedAt: at(30) }),
          message(userMatch, "tb-user-msg", "user", "asking about quasar", { minute: 2 }),
          thread(assistantMatch, project, { title: "Another chat", updatedAt: at(40) }),
          message(assistantMatch, "tb-asst-msg", "assistant", "quasar answer", { minute: 3 }),
        ],
        projections.apply,
        { discard: true },
      );

      const result = yield* search.search({ query: "QUASAR", limit: 10 });
      assert.deepEqual(
        result.matches.map((m) => [m.threadId, m.source, m.snippet, m.messageCreatedAt]),
        [
          [titleMatch, "user", "Plan quasar rollout", null],
          [branchMatch, "user", "feat/quasar-migration", null],
          [userMatch, "user", "asking about quasar", DateTime.formatIso(at(2))],
          [assistantMatch, "assistant", "quasar answer", DateTime.formatIso(at(3))],
        ],
      );
    }),
  );

  it.effect("supports multi-word tokenized queries and ranks phrases above scattered matches", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:multiword");
      yield* createProject(project);

      const titlePhrase = ThreadId.make("thread:mw-title-phrase");
      const titleScattered = ThreadId.make("thread:mw-title-scattered");
      const titlePlusBranch = ThreadId.make("thread:mw-title-branch");
      const userPhrase = ThreadId.make("thread:mw-user-phrase");
      const userScattered = ThreadId.make("thread:mw-user-scattered");
      const assistantScattered = ThreadId.make("thread:mw-asst-scattered");
      const titlePlusMessage = ThreadId.make("thread:mw-title-message");
      const onlyOneToken = ThreadId.make("thread:mw-partial");

      yield* Effect.forEach(
        [
          thread(titlePhrase, project, {
            title: "Mobile outbox sync reliability",
            updatedAt: at(1),
          }),
          thread(titleScattered, project, {
            title: "deliver queued outbox messages on mobile",
            updatedAt: at(2),
          }),
          thread(titlePlusBranch, project, {
            title: "Deliver queued messages on mobile",
            branch: "feat/outbox-retry",
            updatedAt: at(3),
          }),
          thread(userPhrase, project, {
            title: "General troubleshooting",
            updatedAt: at(4),
          }),
          message(userPhrase, "mw-user-phrase-msg", "user", "debug mobile outbox queue", {
            minute: 4,
          }),
          thread(userScattered, project, {
            title: "Another troubleshooting chat",
            updatedAt: at(5),
          }),
          message(
            userScattered,
            "mw-user-scattered-msg",
            "user",
            "deliver queued outbox messages on mobile reliably",
            { minute: 5 },
          ),
          thread(assistantScattered, project, {
            title: "Assistant discussion",
            updatedAt: at(6),
          }),
          message(
            assistantScattered,
            "mw-asst-scattered-msg",
            "assistant",
            "the outbox worker now flushes pending mobile messages",
            { minute: 6 },
          ),
          thread(titlePlusMessage, project, {
            title: "Mobile background sync",
            updatedAt: at(7),
          }),
          message(titlePlusMessage, "mw-title-msg", "user", "flush the pending outbox queue", {
            minute: 7,
          }),
          thread(onlyOneToken, project, {
            title: "Mobile navigation polish",
            updatedAt: at(8),
          }),
          message(onlyOneToken, "mw-partial-msg", "user", "update bottom tabs on mobile", {
            minute: 8,
          }),
        ],
        projections.apply,
        { discard: true },
      );

      const result = yield* search.search({ query: "  mobile   OUTBOX  ", limit: 20 });
      assert.deepEqual(
        result.matches.map((m) => [m.threadId, m.source, m.snippet]),
        [
          [titlePhrase, "user", "Mobile outbox sync reliability"],
          [titleScattered, "user", "deliver queued outbox messages on mobile"],
          [titlePlusBranch, "user", "Deliver queued messages on mobile"],
          [userPhrase, "user", "debug mobile outbox queue"],
          [userScattered, "user", "deliver queued outbox messages on mobile reliably"],
          [
            assistantScattered,
            "assistant",
            "the outbox worker now flushes pending mobile messages",
          ],
          [titlePlusMessage, "user", "flush the pending outbox queue"],
        ],
      );
      // LIKE wildcards in multi-word tokens still match literally.
      assert.deepEqual((yield* search.search({ query: "mobile out%ox" })).matches, []);
    }),
  );

  it.effect("matches pull request refs and skips stack-dismissed links", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:pr-search");
      yield* createProject(project);

      const visiblePr = ThreadId.make("thread:pr-visible");
      const dismissedPr = ThreadId.make("thread:pr-dismissed");
      const legacyPr = ThreadId.make("thread:pr-legacy");

      yield* Effect.forEach(
        [
          thread(visiblePr, project, { title: "Mobile sync", updatedAt: at(10) }),
          thread(dismissedPr, project, { title: "Mobile sync dismissed", updatedAt: at(11) }),
          thread(legacyPr, project, { title: "Legacy PR sync", updatedAt: at(9) }),
        ],
        projections.apply,
        { discard: true },
      );

      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(
          payload_json,
          '$.pullRequests',
          json(${encodeJson([
            {
              number: 334,
              repository: "pingdotgg/t3code",
              url: "https://github.com/pingdotgg/t3code/pull/334",
              source: "manual",
              snapshot: { title: "Queued outbox delivery" },
            },
          ])})
        )
        WHERE thread_id = ${visiblePr}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(
          payload_json,
          '$.pullRequests',
          json(${encodeJson([
            {
              number: 334,
              repository: "pingdotgg/t3code",
              url: "https://github.com/pingdotgg/t3code/pull/334",
              source: "stack-dismissed",
              snapshot: { title: "Queued outbox delivery" },
            },
          ])})
        )
        WHERE thread_id = ${dismissedPr}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(
          payload_json,
          '$.linkedPullRequest',
          json(${encodeJson({
            number: 812,
            repository: "pingdotgg/t3code",
            url: "https://github.com/pingdotgg/t3code/pull/812",
          })})
        )
        WHERE thread_id = ${legacyPr}
      `;

      const multiWordPrResult = yield* search.search({ query: "mobile #334", limit: 10 });
      assert.deepEqual(
        multiWordPrResult.matches.map((m) => m.threadId),
        [visiblePr],
      );

      const legacyResult = yield* search.search({ query: "legacy #812", limit: 10 });
      assert.deepEqual(
        legacyResult.matches.map((m) => m.threadId),
        [legacyPr],
      );
    }),
  );

  it.effect("centers long snippets around multi-word non-contiguous token matches", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:snippet-window");
      const threadId = ThreadId.make("thread:snippet-window");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(threadId, project, { title: "Long transcript", updatedAt: at(10) }),
          message(
            threadId,
            "snippet-long",
            "user",
            `Intro mentioning beacon briefly. ${"Background filler context. ".repeat(22)}We must reconcile queued ledger entries with beacon reliably. ${"Trailing filler details. ".repeat(15)}`,
            { minute: 10 },
          ),
        ],
        projections.apply,
        { discard: true },
      );

      const result = yield* search.search({ query: "beacon ledger", limit: 10 });
      assert.lengthOf(result.matches, 1);
      const snippet = result.matches[0]!.snippet;
      assert.isTrue(snippet.length <= 240);
      assert.isTrue(snippet.toLowerCase().includes("ledger"));
      assert.isTrue(snippet.toLowerCase().includes("beacon"));
      assert.isTrue(snippet.startsWith("…"));
    }),
  );

  it.effect("excludes subagent and director-worker threads before applying LIMIT", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:bg-exclude");
      yield* createProject(project);

      const parent = ThreadId.make("thread:parent-user");
      const events: Array<OrchestrationV2DomainEvent> = [
        thread(parent, project, { title: "Real user thread", updatedAt: at(1) }),
        message(parent, "bg-real-user", "user", "cobalt target thread", { minute: 1 }),
      ];
      // Insert newer subagent and director-worker threads that would exhaust
      // LIMIT = 2 if excluded after LIMIT rather than in eligible_threads.
      for (let i = 0; i < 4; i++) {
        const subId = ThreadId.make(`thread:subagent-${i}`);
        const workerId = ThreadId.make(`director-worker:item:cobalt-${i}`);
        events.push(
          thread(subId, project, {
            title: `cobalt subagent ${i}`,
            parentThreadId: parent,
            relationshipToParent: "subagent",
            updatedAt: at(20 + i),
          }),
          message(subId, `bg-sub-${i}`, "user", "cobalt subagent message", { minute: 20 + i }),
          thread(workerId, project, {
            title: `cobalt worker ${i}`,
            updatedAt: at(30 + i),
          }),
          message(workerId, `bg-worker-${i}`, "user", "cobalt worker message", {
            minute: 30 + i,
          }),
        );
      }
      yield* Effect.forEach(events, projections.apply, { discard: true });

      const result = yield* search.search({ query: "cobalt", limit: 2 });
      assert.deepEqual(
        result.matches.map((m) => m.threadId),
        [parent],
      );
    }),
  );

  it.effect("excludes agent-owned threads (primary and threadIds, archived agents included)", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:agent-owned");
      yield* createProject(project);

      const primary = ThreadId.make("thread:agent-primary");
      const listed = ThreadId.make("thread:agent-listed");
      const archivedAgentPrimary = ThreadId.make("thread:archived-agent-primary");
      const userThread = ThreadId.make("thread:user-visible");

      yield* sql`INSERT INTO workbench_agents (id, revision, document) VALUES (
        'agent:active',
        1,
        ${encodeJson({ primaryThreadId: primary, threadIds: [primary, listed] })}
      )`;
      yield* sql`INSERT INTO workbench_agents (id, revision, document) VALUES (
        'agent:archived',
        1,
        ${encodeJson({
          primaryThreadId: archivedAgentPrimary,
          archivedAt: "2026-09-27T00:00:00Z",
        })}
      )`;
      yield* sql`INSERT INTO workbench_agents (id, revision, document) VALUES (
        'agent:corrupt-json',
        1,
        '{not valid json'
      )`;

      yield* Effect.forEach(
        [
          thread(primary, project, { title: "obsidian primary", updatedAt: at(30) }),
          message(primary, "ao-primary", "user", "obsidian primary msg", { minute: 30 }),
          thread(listed, project, { title: "obsidian listed", updatedAt: at(25) }),
          message(listed, "ao-listed", "user", "obsidian listed msg", { minute: 25 }),
          thread(archivedAgentPrimary, project, { title: "obsidian archived", updatedAt: at(20) }),
          message(archivedAgentPrimary, "ao-archived", "user", "obsidian archived msg", {
            minute: 20,
          }),
          thread(userThread, project, { title: "Normal thread", updatedAt: at(5) }),
          message(userThread, "ao-user", "user", "obsidian user msg", { minute: 5 }),
        ],
        projections.apply,
        { discard: true },
      );

      const result = yield* search.search({ query: "obsidian", limit: 2 });
      assert.deepEqual(
        result.matches.map((m) => m.threadId),
        [userThread],
      );
    }),
  );

  it.effect("discovers archived user threads ranked after active threads", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:archived-user");
      yield* createProject(project);

      const activeAssistant = ThreadId.make("thread:active-asst");
      const archivedTitle = ThreadId.make("thread:archived-title");
      const archivedUserMsg = ThreadId.make("thread:archived-user-msg");
      const archivedSystem = ThreadId.make("thread:archived-system");
      yield* Effect.forEach(
        [
          thread(activeAssistant, project, { title: "Active chat", updatedAt: at(1) }),
          message(activeAssistant, "au-active", "assistant", "zephyr in assistant reply", {
            minute: 1,
          }),
          thread(archivedTitle, project, {
            title: "Zephyr design notes",
            createdBy: "user",
            archivedAt: at(10),
            updatedAt: at(10),
          }),
          thread(archivedUserMsg, project, {
            title: "Old thread",
            createdBy: "user",
            archivedAt: at(20),
            updatedAt: at(20),
          }),
          message(archivedUserMsg, "au-archived-msg", "user", "zephyr user note", { minute: 20 }),
          thread(archivedSystem, project, {
            title: "Zephyr system task",
            createdBy: "system",
            archivedAt: at(30),
            updatedAt: at(30),
          }),
        ],
        projections.apply,
        { discard: true },
      );

      const result = yield* search.search({ query: "zephyr", limit: 10 });
      assert.deepEqual(
        result.matches.map((m) => [m.threadId, m.source, m.snippet]),
        [
          [activeAssistant, "assistant", "zephyr in assistant reply"],
          [archivedTitle, "user", "Zephyr design notes"],
          [archivedUserMsg, "user", "zephyr user note"],
        ],
      );
    }),
  );

  it.effect("reports an unreadable match as a decode failure", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:search-corrupt");
      const threadId = ThreadId.make("thread:corrupt");
      yield* createProject(project);
      yield* Effect.forEach(
        [thread(threadId, project), message(threadId, "corrupt", "user", "20260927")],
        projections.apply,
        { discard: true },
      );
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.text', 20260927)
        WHERE message_id = 'corrupt'
      `;

      const error = yield* Effect.flip(search.search({ query: "0260927" }));
      assert.equal(error.operation, "decode");
    }),
  );
  it.effect("returns a bounded original request instead of a later continuation", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:purpose");
      const id = ThreadId.make("thread:purpose");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(id, project),
          message(id, "purpose-system", "system", "System instructions", { minute: 0 }),
          message(id, "purpose-command", "user", "\n /help", { minute: 1 }),
          message(id, "purpose-blank", "user", "\t \n", { minute: 2 }),
          message(id, "purpose-stream", "user", "Unfinished", { minute: 3, streaming: true }),
          message(
            id,
            "purpose-original",
            "user",
            "<workbench-agent>Private agent instructions</workbench-agent>Build a session summary. " +
              "Keep original context. ".repeat(50),
            { minute: 4 },
          ),
          message(id, "purpose-recent", "user", "Now change the colors", { minute: 55 }),
        ],
        projections.apply,
        { discard: true },
      );
      const result = yield* search.originalRequest(id);
      assert.isTrue(result.text?.startsWith("Build a session summary.") ?? false);
      assert.isFalse(result.text?.includes("Private agent instructions") ?? true);
      assert.isTrue((result.text?.length ?? 999) <= 420);
      assert.isTrue(result.text?.endsWith("…") ?? false);
    }),
  );

  it.effect("reads a pending legacy import without hydrating or replacing its original goal", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:purpose-legacy");
      const id = ThreadId.make("thread:purpose-legacy");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(id, project),
          message(id, "legacy-latest", "user", "Recent continuation", { minute: 55 }),
        ],
        projections.apply,
        { discard: true },
      );
      yield* sql`INSERT INTO orchestration_v2_legacy_imports
        (thread_id, source_updated_at, shell_imported_at, transcript_imported_at)
        VALUES (${id}, '2026-09-27T00:00:00Z', '2026-09-27T00:00:00Z', NULL)`;
      yield* sql`INSERT INTO projection_thread_messages
        (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
        VALUES ('legacy-original', ${id}, 'user', 'Build my original dashboard.', 0,
        '2026-09-27T00:01:00Z', '2026-09-27T00:01:00Z')`;
      assert.deepEqual(yield* search.originalRequest(id), { text: "Build my original dashboard." });
      const rows =
        yield* sql`SELECT transcript_imported_at FROM orchestration_v2_legacy_imports WHERE thread_id = ${id}`;
      assert.isNull(rows[0]?.transcript_imported_at);
      // After hydration, V2 is authoritative. Do not resurrect legacy messages
      // that may have been intentionally removed from the current transcript.
      yield* sql`UPDATE orchestration_v2_legacy_imports SET transcript_imported_at = '2026-09-27T01:00:00Z' WHERE thread_id = ${id}`;
      assert.deepEqual(yield* search.originalRequest(id), { text: "Recent continuation" });
    }),
  );

  it.effect("does not invent goals or expose deleted sessions and projects", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:purpose-deleted");
      const id = ThreadId.make("thread:purpose-deleted");
      const empty = ThreadId.make("thread:purpose-empty");
      const archived = ThreadId.make("thread:purpose-archived");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(id, project, { deletedAt: at(4) }),
          message(id, "deleted-purpose", "user", "Deleted content"),
          thread(empty, project),
          message(empty, "assistant-purpose", "assistant", "An assistant answer is not a goal"),
          thread(archived, project, { archivedAt: at(4) }),
          message(archived, "archived-purpose", "user", "Archived original request"),
        ],
        projections.apply,
        { discard: true },
      );
      assert.deepEqual(yield* search.originalRequest(id), { text: null });
      assert.deepEqual(yield* search.originalRequest(empty), { text: null });
      assert.deepEqual(yield* search.originalRequest(ThreadId.make("thread:purpose-missing")), {
        text: null,
      });
      assert.deepEqual(yield* search.originalRequest(archived), {
        text: "Archived original request",
      });
      yield* sql`UPDATE projection_projects SET deleted_at = '2026-09-27T01:00:00Z' WHERE project_id = ${project}`;
      assert.deepEqual(yield* search.originalRequest(archived), { text: null });
    }),
  );

  it.effect("quotes FTS5 syntax tokens safely and falls back cleanly for short tokens", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:fts-edge");
      const specialThread = ThreadId.make("thread:fts-special");
      const shortThread = ThreadId.make("thread:fts-short");
      const crossShortThread = ThreadId.make("thread:fts-cross-short");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(specialThread, project, { title: "Parser notes", updatedAt: at(10) }),
          message(
            specialThread,
            "special-msg",
            "user",
            'Check foo"bar NEAR/3 (test) NOT baz* handling',
            { minute: 10 },
          ),
          thread(shortThread, project, { title: "General cleanup", updatedAt: at(11) }),
          message(shortThread, "short-msg", "user", "Ship go pr fix quickly", { minute: 11 }),
          thread(crossShortThread, project, { title: "Mobile #5 release", updatedAt: at(12) }),
          message(crossShortThread, "cross-short-msg", "assistant", "Completed rollout check", {
            minute: 12,
          }),
        ],
        projections.apply,
        { discard: true },
      );

      const special = yield* search.search({
        query: 'foo"bar NEAR/3 (test) NOT baz*',
        limit: 10,
      });
      assert.deepEqual(
        special.matches.map((m) => m.threadId),
        [specialThread],
      );

      const shortOnly = yield* search.search({ query: "go pr", limit: 10 });
      assert.deepEqual(
        shortOnly.matches.map((m) => m.threadId),
        [shortThread],
      );

      const crossShort = yield* search.search({ query: "#5 rollout", limit: 10 });
      assert.deepEqual(
        crossShort.matches.map((m) => [m.threadId, m.source]),
        [[crossShortThread, "assistant"]],
      );

      // Reverse cross-field mixed short+trigram (trigram in metadata, <3-char token in message)
      // plus direct mixed short+trigram in message body ("phase 4").
      const reverseCrossThread = ThreadId.make("thread:fts-reverse-cross-short");
      const directMixedThread = ThreadId.make("thread:fts-direct-mixed-short");
      yield* Effect.forEach(
        [
          thread(reverseCrossThread, project, { title: "Rollout checklist", updatedAt: at(13) }),
          message(reverseCrossThread, "rev-cross-msg", "assistant", "Verified item #5 today", {
            minute: 13,
          }),
          thread(directMixedThread, project, { title: "Audit notes", updatedAt: at(14) }),
          message(directMixedThread, "direct-mixed-msg", "user", "Completed phase 4 checks", {
            minute: 14,
          }),
        ],
        projections.apply,
        { discard: true },
      );

      const bothCrossDirections = yield* search.search({ query: "rollout #5", limit: 10 });
      assert.deepEqual(
        bothCrossDirections.matches.map((m) => [m.threadId, m.source]),
        [
          [reverseCrossThread, "assistant"],
          [crossShortThread, "assistant"],
        ],
      );

      const directMixed = yield* search.search({ query: "phase 4", limit: 10 });
      assert.deepEqual(
        directMixed.matches.map((m) => [m.threadId, m.source]),
        [[directMixedThread, "user"]],
      );
    }),
  );

  it.effect(
    "short-circuits lower-rank arms when active metadata matches fill limit, and falls through otherwise",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const project = ProjectId.make("project:rank-gate");
        const activeMeta1 = ThreadId.make("thread:gate-active-meta-1");
        const activeMeta2 = ThreadId.make("thread:gate-active-meta-2");
        const activeMsg = ThreadId.make("thread:gate-active-msg");
        const archivedMeta = ThreadId.make("thread:gate-archived-meta");
        yield* createProject(project);
        yield* Effect.forEach(
          [
            thread(activeMeta1, project, { title: "Quartz alpha", updatedAt: at(20) }),
            thread(activeMeta2, project, { title: "Quartz beta", updatedAt: at(21) }),
            thread(activeMsg, project, { title: "Unrelated title", updatedAt: at(25) }),
            message(activeMsg, "gate-msg", "user", "Discussing quartz pipeline", { minute: 25 }),
            thread(archivedMeta, project, {
              title: "Quartz archived",
              updatedAt: at(30),
              archivedAt: at(30),
            }),
          ],
          projections.apply,
          { discard: true },
        );

        const gated = yield* search.search({ query: "quartz", limit: 2 });
        assert.deepEqual(
          gated.matches.map((m) => [m.threadId, m.snippet]),
          [
            [activeMeta2, "Quartz beta"],
            [activeMeta1, "Quartz alpha"],
          ],
        );

        const fallthrough = yield* search.search({ query: "quartz", limit: 5 });
        assert.deepEqual(
          fallthrough.matches.map((m) => [m.threadId, m.snippet]),
          [
            [activeMeta2, "Quartz beta"],
            [activeMeta1, "Quartz alpha"],
            [activeMsg, "Discussing quartz pipeline"],
            [archivedMeta, "Quartz archived"],
          ],
        );
      }),
  );

  it.effect(
    "combines active and archived user threads without duplicates while skipping archived non-user threads and malformed agent docs",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;
        const project = ProjectId.make("project:archived-user-partial-index");
        const activeUser = ThreadId.make("thread:halcyon-active");
        const archivedExplicitUser = ThreadId.make("thread:halcyon-archived-user");
        const archivedOmittedCreatedBy = ThreadId.make("thread:halcyon-archived-default");
        const archivedSystem = ThreadId.make("thread:halcyon-archived-system");
        const archivedAgent = ThreadId.make("thread:halcyon-archived-agent");
        const deletedCorrupt = ThreadId.make("thread:halcyon-deleted-corrupt");
        yield* createProject(project);
        yield* Effect.forEach(
          [
            thread(activeUser, project, { title: "Halcyon active thread", updatedAt: at(10) }),
            thread(archivedExplicitUser, project, {
              title: "Halcyon archived explicit user",
              createdBy: "user",
              archivedAt: at(12),
              updatedAt: at(12),
            }),
            thread(archivedOmittedCreatedBy, project, {
              title: "Halcyon archived default user",
              archivedAt: at(11),
              updatedAt: at(11),
            }),
            thread(archivedSystem, project, {
              title: "Halcyon archived system",
              createdBy: "system",
              archivedAt: at(13),
              updatedAt: at(13),
            }),
            thread(archivedAgent, project, {
              title: "Halcyon archived agent",
              createdBy: "agent",
              archivedAt: at(14),
              updatedAt: at(14),
            }),
          ],
          projections.apply,
          { discard: true },
        );
        // Strip $.createdBy from archivedOmittedCreatedBy so coalesce(..., 'user') = 'user' is exercised.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_remove(payload_json, '$.createdBy')
          WHERE thread_id = ${archivedOmittedCreatedBy}
        `;
        // Insert a deleted malformed-JSON thread and a malformed workbench_agents row.
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            payload_json, created_at, updated_at, archived_at, deleted_at
          ) VALUES (
            ${deletedCorrupt}, ${project}, 'Halcyon deleted corrupt', 'codex', 'full-access',
            'default', '{corrupt-json', '2026-09-27T00:09:00.000Z', '2026-09-27T00:09:00.000Z', '2026-09-27T00:09:00.000Z', '2026-09-27T00:09:00.000Z'
          )
        `;
        yield* sql`
          INSERT INTO workbench_agents (id, revision, document)
          VALUES ('agent:corrupt-search-doc', 1, '{corrupt-json')
        `;

        const result = yield* search.search({ query: "halcyon", limit: 10 });
        assert.deepEqual(
          result.matches.map((m) => m.threadId),
          [activeUser, archivedExplicitUser, archivedOmittedCreatedBy],
        );
      }),
  );
});

it.effect(
  "uses partial indexes and hashed agent-owned NOT IN with zero thread table scans pre- and post-ANALYZE",
  () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;

      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let i = 0; i < 5; i += 1) {
            yield* sql`
              INSERT INTO projection_projects (
                project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
              ) VALUES (
                ${`project:plan-${i}`}, ${`Plan Project ${i}`}, ${`/work/plan-${i}`}, '[]',
                '2026-09-27T00:00:00.000Z', '2026-09-27T00:00:00.000Z', NULL
              )
            `;
          }
          for (let i = 0; i < 120; i += 1) {
            const createdBy = i % 2 === 0 ? "system" : "agent";
            yield* sql`
              INSERT INTO orchestration_v2_projection_threads (
                thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                payload_json, created_at, updated_at, archived_at, deleted_at
              ) VALUES (
                ${`thread:plan-bg-${i}`}, ${`project:plan-${i % 5}`}, ${`Background ${i}`},
                'codex', 'full-access', 'default', ${`{"createdBy":"${createdBy}"}`},
                '2026-09-27T00:00:00.000Z', '2026-09-27T00:00:00.000Z',
                '2026-09-27T00:05:00.000Z', NULL
              )
            `;
          }
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              payload_json, created_at, updated_at, archived_at, deleted_at
            ) VALUES
              ('thread:plan-active-1', 'project:plan-0', 'Quicksilverplan active match', 'codex', 'full-access', 'default', '{"createdBy":"user"}', '2026-09-27T00:00:00.000Z', '2026-09-27T00:10:00.000Z', NULL, NULL),
              ('thread:plan-archived-1', 'project:plan-1', 'Quicksilverplan archived match', 'codex', 'full-access', 'default', '{"createdBy":"user"}', '2026-09-27T00:00:00.000Z', '2026-09-27T00:09:00.000Z', '2026-09-27T00:09:00.000Z', NULL)
          `;
          for (let i = 0; i < 10; i += 1) {
            yield* sql`
              INSERT INTO workbench_agents (id, revision, document)
              VALUES (
                ${`agent:plan-${i}`},
                1,
                ${`{"primaryThreadId":"thread:plan-agent-${i}","threadIds":["thread:plan-agent-${i}"]}`}
              )
            `;
          }
        }),
      );

      const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const record: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          queries.push(statement.compile());
          return statement;
        });

      const result = yield* search
        .search({ query: "quicksilverplan", limit: 10 })
        .pipe(Effect.provideService(Statement.CurrentTransformer, record));
      assert.deepEqual(
        result.matches.map((m) => m.threadId),
        [ThreadId.make("thread:plan-active-1"), ThreadId.make("thread:plan-archived-1")],
      );

      const searchQuery = queries.find(([query]) => query.includes("eligible_thread_candidates"));
      assert.isDefined(searchQuery);

      const assertIndexedPlan = (phase: "pre-ANALYZE" | "post-ANALYZE") =>
        Effect.gen(function* () {
          const plan = yield* sql.unsafe<{
            readonly id: number;
            readonly parent: number;
            readonly detail: string;
          }>(`EXPLAIN QUERY PLAN ${searchQuery![0]}`, searchQuery![1]);
          const details = plan.map((row) => row.detail).join("\n");
          const byId = new Map(plan.map((row) => [row.id, row]));
          const isDescendantOf = (rowId: number, ancestorDetail: string): boolean => {
            let current = byId.get(rowId);
            while (current !== undefined) {
              if (current.detail === ancestorDetail) return true;
              current = byId.get(current.parent);
            }
            return false;
          };
          assert.isTrue(
            details.includes("orchestration_v2_projection_threads_search_active_idx"),
            `[${phase}] Expected active partial index in ThreadSearch plan, got:\n${details}`,
          );
          assert.isTrue(
            details.includes("orchestration_v2_projection_threads_search_archived_user_idx"),
            `[${phase}] Expected archived-user partial index in ThreadSearch plan, got:\n${details}`,
          );
          assert.isTrue(
            details.includes("LIST SUBQUERY"),
            `[${phase}] Expected hashed LIST SUBQUERY for agent_owned_threads NOT IN, got:\n${details}`,
          );
          assert.isFalse(
            details.includes("SCAN owned"),
            `[${phase}] Unexpected correlated SCAN owned in ThreadSearch plan:\n${details}`,
          );
          assert.isFalse(
            plan.some(
              (row) =>
                isDescendantOf(row.id, "MATERIALIZE eligible_threads") &&
                /^SCAN threads\b(?! USING INDEX )/.test(row.detail),
            ),
            `[${phase}] Unexpected full table scan inside eligible_threads:\n${details}`,
          );
          assert.isFalse(
            details.includes("SCAN orchestration_v2_projection_threads"),
            `[${phase}] Unexpected full table scan on orchestration_v2_projection_threads:\n${details}`,
          );
          assert.isFalse(
            details.includes("orchestration_v2_projection_threads_project_updated_idx"),
            `[${phase}] Unexpected full project_updated index scan on threads:\n${details}`,
          );
        });

      yield* assertIndexedPlan("pre-ANALYZE");
      yield* sql`ANALYZE`;
      yield* assertIndexedPlan("post-ANALYZE");
    }).pipe(Effect.provide(TestLayer)),
);
