import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AGENT_SECRET_ALLOW_TASK_TTL_MS,
  AGENT_SECRET_USE_DENY_COOLDOWN_MS,
  AGENT_SECRET_USE_REQUEST_TTL_MS,
  AgentSecretError,
  ThreadId,
  WS_METHODS,
  type ProjectId,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { observeRpcEffect, observeRpcStream } from "../observability/RpcInstrumentation.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as AgentApprovals from "./AgentApprovals.ts";
import * as AgentSecrets from "./AgentSecrets.ts";
import * as AgentWorkspace from "./AgentWorkspace.ts";

/**
 * Accounts & keys: grants, "ask each time", the use log, spend and sign-in cards. The security
 * bar: no value in any response, log, span, table or error; nothing is handed over before the
 * owner's OK; deny, expiry and revoke stop it at once; card data is never stored.
 */

const projectA = "project-a" as ProjectId;
const projectB = "project-b" as ProjectId;
const threadA = ThreadId.make("thread-a");
const threadA2 = ThreadId.make("thread-a-2");
const threadB = ThreadId.make("thread-b");
const threadC = ThreadId.make("thread-c");
/** Distinctive on purpose: every leak check searches for it. */
const VALUE = "sk_live_Acct-needle-90210";
const NEEDLE = "needle-90210";

const projectOf: Record<string, ProjectId> = {
  [threadA]: projectA,
  [threadA2]: projectA,
  [threadB]: projectB,
  [threadC]: projectA,
};

const makeAgent = (id: string, primary: ThreadId): WorkspaceAgent => ({
  profile: {
    id,
    name: `Agent ${id.slice(-1).toUpperCase()}`,
    description: "",
    instructions: "",
    color: "#ffffff",
    pinned: false,
    projectKey: "",
    runtimeMode: "inherit",
    modelSelection: null,
  },
  revision: 0,
  archive: null,
  recovery: { disposition: "ready", summary: "", blockers: [], verifiedAt: null, evidence: [] },
  memories: [],
  primaryThreadId: primary,
  updatedAt: "2026-10-04T00:00:00.000Z",
});

type SentMessage = Parameters<
  ThreadManagementService.ThreadManagementServiceShape["sendToThread"]
>[0];

const makeLayer = (
  sent: Ref.Ref<ReadonlyArray<SentMessage>>,
  sharedBrowser = false,
  options?: {
    readonly missingThreads?: ReadonlySet<string>;
    readonly failingThreads?: ReadonlySet<string>;
  },
) => {
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) => {
      if (options?.failingThreads?.has(threadId)) {
        return Effect.fail(new Error("transient lookup failure") as never);
      }
      if (options?.missingThreads?.has(threadId)) {
        return Effect.succeed(null);
      }
      return Effect.succeed({
        projectId: projectOf[threadId] ?? projectA,
        title: `Conversation ${threadId}`,
        archivedAt: null,
        deletedAt: null,
      } as never);
    },
    sendToThread: (input) =>
      Ref.update(sent, (all) => [...all, input]).pipe(Effect.as({} as never)),
  });
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-accounts-test-" });
  const store = ServerSecretStore.layer.pipe(Layer.provide(config));
  const settings = ServerSettings.layerTest({ director2: { sharedBrowser } });
  const base = Layer.mergeAll(AgentWorkspace.layer, threads, store, config, settings).pipe(
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(NodeServices.layer),
  );
  return AgentApprovals.layer.pipe(
    Layer.provideMerge(AgentSecrets.layer),
    Layer.provideMerge(base),
  );
};

const withHarness = <A, E>(
  body: (
    sent: Ref.Ref<ReadonlyArray<SentMessage>>,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeLayer>> | Scope.Scope>,
  sharedBrowser = false,
) =>
  Effect.gen(function* () {
    const sent = yield* Ref.make<ReadonlyArray<SentMessage>>([]);
    return yield* Effect.scoped(body(sent).pipe(Effect.provide(makeLayer(sent, sharedBrowser))));
  });

/** agent-a owns the secret; agent-b and agent-c are others, in project B and project A. */
const seed = Effect.gen(function* () {
  const workspace = yield* AgentWorkspace.AgentWorkspace;
  yield* workspace.save({ agent: makeAgent("agent-a", threadA), expectedRevision: 0 });
  yield* workspace.save({ agent: makeAgent("agent-b", threadB), expectedRevision: 0 });
  yield* workspace.save({ agent: makeAgent("agent-c", threadC), expectedRevision: 0 });
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
    VALUES ('project-a', 'Website', '/tmp/a', '[]', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', NULL)`.pipe(
    Effect.ignore,
  );
  const secrets = yield* AgentSecrets.AgentSecrets;
  const summary = yield* secrets.set({
    agentId: "agent-a",
    name: "OPENROUTER_API_KEY",
    label: "OpenRouter",
    kind: "api_key",
    value: Redacted.make(VALUE),
  });
  return summary.id;
});

const show = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "bigint" ? entry.toString() : entry,
  );

/** Every row of every table this feature reads or writes. */
const dumpTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return show({
    secrets: yield* sql`SELECT * FROM workbench_agent_secrets`,
    requests: yield* sql`SELECT * FROM workbench_agent_secret_requests`,
    grants: yield* sql`SELECT * FROM workbench_agent_secret_grants`,
    uses: yield* sql`SELECT * FROM workbench_agent_secret_uses`,
    useRequests: yield* sql`SELECT * FROM workbench_agent_secret_use_requests`,
    spends: yield* sql`SELECT * FROM workbench_spend_requests`,
    signIns: yield* sql`SELECT * FROM workbench_sign_in_requests`,
  });
});

const outcomes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly outcome: string; readonly agent_id: string }>`
    SELECT outcome, agent_id FROM workbench_agent_secret_uses ORDER BY rowid
  `;
  return rows.map((row) => `${row.agent_id}:${row.outcome}`);
});

const fileExists = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.exists(path);
  });

const reasonOf = <A>(effect: Effect.Effect<A, AgentSecretError>) =>
  Effect.flip(effect).pipe(Effect.map((error) => error.reason));

it.effect("ask each time: nothing is written until the owner allows, and once means once", () =>
  withHarness((sent) =>
    Effect.gen(function* () {
      const secretId = yield* seed;
      const secrets = yield* AgentSecrets.AgentSecrets;
      const approvals = yield* AgentApprovals.AgentApprovals;
      // Today's behaviour first: an existing secret is usable by its own agent without asking.
      const path = yield* secrets.useFile({
        agentId: "agent-a",
        name: "OPENROUTER_API_KEY",
        threadId: threadA,
      });
      assert.isTrue(yield* fileExists(path));

      yield* secrets.setPolicy({ secretId, policy: "ask" });
      // Switching to "ask" removes the file already handed out.
      assert.isFalse(yield* fileExists(path));

      const use = { agentId: "agent-a", name: "OPENROUTER_API_KEY", threadId: threadA };
      const first = yield* Effect.flip(
        secrets.useFile({ ...use, purpose: "run the weekly rank check" }),
      );
      assert.equal(first.reason, "approval_pending");
      assert.isString(first.requestId);
      assert.isFalse(yield* fileExists(path));
      // Asking again while it waits is the same card, not a second one.
      const again = yield* Effect.flip(secrets.useFile(use));
      assert.equal(again.requestId, first.requestId);
      // The typing route is gated by the same card.
      assert.equal(yield* reasonOf(secrets.useForTyping(use)), "approval_pending");

      const { approvals: cards } = yield* approvals.list;
      assert.equal(cards.length, 1);
      const card = cards[0]!;
      assert.equal(card._tag, "secret_use");
      if (card._tag !== "secret_use") return;
      assert.equal(card.secretName, "OPENROUTER_API_KEY");
      assert.equal(card.agentLabel, "Agent A");
      assert.equal(card.purpose, "run the weekly rank check");

      yield* approvals.answer({ _tag: "secret_use", id: card.id, decision: "allow_once" });
      assert.include(
        (yield* Ref.get(sent)).map((message) => message.text).join("\n"),
        "allowed you to use the secret OPENROUTER_API_KEY once",
      );
      const allowed = yield* secrets.useFile(use);
      assert.equal(allowed, path);
      assert.isTrue(yield* fileExists(path));
      // Once is spent: the next use asks again.
      assert.equal(yield* reasonOf(secrets.useFile(use)), "approval_pending");
      // An answered card cannot be answered again.
      assert.equal(
        yield* Effect.flip(
          approvals.answer({ _tag: "secret_use", id: card.id, decision: "allow_task" }),
        ).pipe(Effect.map((error) => ("reason" in error ? error.reason : ""))),
        "request_resolved",
      );
      assert.deepEqual(yield* outcomes, [
        "agent-a:used",
        "agent-a:requested",
        "agent-a:allowed_once",
        "agent-a:used",
        "agent-a:requested",
      ]);
      assert.notInclude(yield* dumpTables, NEEDLE);
    }),
  ),
);

it.effect("ask each time: allow for this task covers that conversation only", () =>
  withHarness(() =>
    Effect.gen(function* () {
      const secretId = yield* seed;
      const secrets = yield* AgentSecrets.AgentSecrets;
      const approvals = yield* AgentApprovals.AgentApprovals;
      yield* secrets.setPolicy({ secretId, policy: "ask" });
      const use = { agentId: "agent-a", name: "OPENROUTER_API_KEY", threadId: threadA };
      const pending = yield* Effect.flip(secrets.useFile(use));
      yield* approvals.answer({
        _tag: "secret_use",
        id: pending.requestId ?? "",
        decision: "allow_task",
      });
      yield* secrets.useFile(use);
      yield* secrets.useFile(use);
      // Another conversation of the same agent still has to ask.
      assert.equal(
        yield* reasonOf(secrets.useFile({ ...use, threadId: threadA2 })),
        "approval_pending",
      );
      // And the task allowance ends.
      yield* TestClock.adjust(Duration.millis(AGENT_SECRET_ALLOW_TASK_TTL_MS + 1_000));
      assert.equal(yield* reasonOf(secrets.useFile(use)), "approval_pending");
    }),
  ),
);

it.effect("ask each time: a denial and an expiry both refuse, with nothing written", () =>
  withHarness((sent) =>
    Effect.gen(function* () {
      const secretId = yield* seed;
      const secrets = yield* AgentSecrets.AgentSecrets;
      const approvals = yield* AgentApprovals.AgentApprovals;
      const fs = yield* FileSystem.FileSystem;
      yield* secrets.setPolicy({ secretId, policy: "ask" });
      const use = { agentId: "agent-a", name: "OPENROUTER_API_KEY", threadId: threadA };

      const denied = yield* Effect.flip(secrets.useFile(use));
      yield* approvals.answer({ _tag: "secret_use", id: denied.requestId ?? "", decision: "deny" });
      assert.equal(yield* reasonOf(secrets.useFile(use)), "approval_denied");
      assert.equal(yield* reasonOf(secrets.useForTyping(use)), "approval_denied");
      assert.include(
        (yield* Ref.get(sent)).map((message) => message.text).join("\n"),
        "The owner denied using the secret OPENROUTER_API_KEY",
      );

      // A conversation nobody answered runs out. (The denial holds for the whole agent for ten
      // minutes, so this starts after it.)
      yield* TestClock.adjust(Duration.millis(AGENT_SECRET_USE_DENY_COOLDOWN_MS + 1_000));
      const other = { ...use, threadId: threadA2 };
      const waiting = yield* Effect.flip(secrets.useFile(other));
      assert.equal(waiting.reason, "approval_pending");
      yield* TestClock.adjust(Duration.millis(AGENT_SECRET_USE_REQUEST_TTL_MS + 1_000));
      assert.equal(yield* reasonOf(secrets.useFile(other)), "approval_expired");
      // The owner can no longer allow the expired card.
      const late = yield* Effect.flip(
        approvals.answer({
          _tag: "secret_use",
          id: waiting.requestId ?? "",
          decision: "allow_once",
        }),
      );
      assert.equal("reason" in late ? late.reason : "", "request_expired");
      // After the expiry is reported, the next call asks again.
      assert.equal(yield* reasonOf(secrets.useFile(other)), "approval_pending");

      // No secret file was ever written for agent-a.
      const config = yield* ServerConfig.ServerConfig;
      const root = `${config.stateDir}/${AgentSecrets.AGENT_SECRET_FILES_DIRECTORY}`;
      const written = (yield* fs.exists(root))
        ? (yield* fs.readDirectory(root, { recursive: true })).filter((entry) =>
            entry.endsWith("OPENROUTER_API_KEY"),
          )
        : [];
      assert.deepEqual(written, []);
      const log = yield* outcomes;
      assert.include(log, "agent-a:denied");
      assert.include(log, "agent-a:expired");
    }),
  ),
);

it.effect("grants are per agent or project, and revoke takes effect at once", () =>
  withHarness(() =>
    Effect.gen(function* () {
      const secretId = yield* seed;
      const secrets = yield* AgentSecrets.AgentSecrets;
      const useB = { agentId: "agent-b", name: "OPENROUTER_API_KEY", threadId: threadB };
      const useC = { agentId: "agent-c", name: "OPENROUTER_API_KEY", threadId: threadC };
      // Nobody else may use it by default, and it does not even show as there.
      assert.equal(yield* reasonOf(secrets.useFile(useB)), "secret_not_found");
      assert.deepEqual(yield* secrets.listUsable({ agentId: "agent-b", threadId: threadB }), []);

      yield* secrets.grant({ secretId, grantee: { kind: "agent", id: "agent-b" } });
      const pathB = yield* secrets.useFile(useB);
      assert.isTrue(yield* fileExists(pathB));
      const listedB = yield* secrets.listUsable({ agentId: "agent-b", threadId: threadB });
      assert.deepEqual(
        listedB.map((entry) => [entry.summary.name, entry.shared]),
        [["OPENROUTER_API_KEY", true]],
      );
      // The thread's masking covers a shared secret too.
      const masked = yield* secrets.valuesForThread(threadB);
      assert.equal(masked.length, 1);

      yield* secrets.revoke({ secretId, grantee: { kind: "agent", id: "agent-b" } });
      assert.isFalse(yield* fileExists(pathB));
      assert.equal(yield* reasonOf(secrets.useFile(useB)), "not_granted");
      assert.equal(yield* reasonOf(secrets.useForTyping(useB)), "not_granted");

      // A project grant reaches every agent working in that project, and only there.
      yield* secrets.grant({ secretId, grantee: { kind: "project", id: projectA } });
      const pathC = yield* secrets.useFile(useC);
      assert.isTrue(yield* fileExists(pathC));
      assert.equal(yield* reasonOf(secrets.useFile(useB)), "not_granted");
      yield* secrets.revoke({ secretId, grantee: { kind: "project", id: projectA } });
      assert.isFalse(yield* fileExists(pathC));
      assert.equal(yield* reasonOf(secrets.useFile(useC)), "not_granted");

      // The owner's own access can be revoked and restored.
      const useA = { agentId: "agent-a", name: "OPENROUTER_API_KEY", threadId: threadA };
      const pathA = yield* secrets.useFile(useA);
      yield* secrets.revoke({ secretId, grantee: { kind: "owner", id: "agent-a" } });
      assert.isFalse(yield* fileExists(pathA));
      assert.equal(yield* reasonOf(secrets.useFile(useA)), "not_granted");
      assert.equal(
        (yield* secrets
          .createRequest({
            agentId: "agent-a",
            threadId: threadA,
            name: "OPENROUTER_API_KEY",
            label: "x",
            reason: "x",
            kind: "api_key",
            replace: false,
          })
          .pipe(Effect.flip)).reason,
        "not_granted",
      );
      yield* secrets.grant({ secretId, grantee: { kind: "owner", id: "agent-a" } });
      yield* secrets.useFile(useA);

      // Grants that name nothing real are refused.
      assert.equal(
        yield* reasonOf(secrets.grant({ secretId, grantee: { kind: "agent", id: "agent-zz" } })),
        "grant_invalid",
      );
      assert.equal(
        yield* reasonOf(secrets.grant({ secretId, grantee: { kind: "project", id: "nope" } })),
        "grant_invalid",
      );

      const snapshot = yield* secrets.accounts;
      const account = snapshot.secrets[0]!;
      assert.equal(account.ownerLabel, "Agent A");
      assert.deepEqual(
        account.grants.map((grant) => grant.kind),
        ["owner"],
      );
      assert.equal(account.lastUse?.agentId, "agent-a");
      assert.include(
        account.recentUses.map((use) => `${use.agentLabel}:${use.outcome}`),
        "Agent B:blocked",
      );
      assert.notInclude(show(snapshot), NEEDLE);
      assert.notInclude(yield* dumpTables, NEEDLE);
    }),
  ),
);

it.effect("card numbers, security codes and ID numbers are refused and never stored", () =>
  withHarness(() =>
    Effect.gen(function* () {
      yield* seed;
      const secrets = yield* AgentSecrets.AgentSecrets;
      const approvals = yield* AgentApprovals.AgentApprovals;
      const store = yield* ServerSecretStore.ServerSecretStore;
      const set = (name: string, value: string) =>
        secrets.set({
          agentId: "agent-a",
          name,
          label: "Card",
          kind: "other",
          value: Redacted.make(value),
        });
      for (const value of [
        "4111 1111 1111 1111",
        "4111111111111111",
        "5500-0000-0000-0004",
        "123",
        "4321",
        "078-05-1120",
      ]) {
        const refused = yield* Effect.flip(set("PAYMENT_THING", value));
        assert.equal(refused.reason, "card_data", value);
        assert.equal(refused.message, "CodeWrench doesn't store card numbers.");
        assert.notInclude(refused.message, value);
      }
      for (const name of [
        "CARD_CVV",
        "CREDIT_CARD_NUMBER",
        "CARD_NUMBER",
        "MY_SSN",
        "PASSPORT_NO",
      ]) {
        assert.equal(yield* reasonOf(set(name, "ordinary-token-123456")), "card_data", name);
        assert.equal(
          yield* reasonOf(
            secrets.createRequest({
              agentId: "agent-a",
              threadId: threadA,
              name,
              label: "Card",
              reason: "pay",
              kind: "other",
              replace: false,
            }),
          ),
          "card_data",
          name,
        );
      }
      // Ordinary tokens with long digit runs are kept: a Slack-style token and a numeric-looking key.
      yield* set("SLACK_BOT_TOKEN", "xoxb-123456789012-4111111111111111-AbCdEf");
      yield* set("ACCOUNT_REF", "acct_4111111111111111");
      const names = (yield* secrets.list({ agentId: "agent-a" })).secrets.map((s) => s.name);
      assert.notInclude(names, "PAYMENT_THING");
      assert.notInclude(names, "CARD_CVV");
      // Nothing reached the server secret store either.
      const fs = yield* FileSystem.FileSystem;
      const storeFiles = yield* fs.readDirectory(store.directory ?? "");
      assert.isFalse(
        storeFiles.some((file) => file.includes("PAYMENT_THING") || file.includes("CARD_")),
      );
      assert.notInclude(yield* dumpTables, "4111 1111");

      // Spend requests refuse card data in any field.
      const refusedSpend = yield* Effect.flip(
        approvals.requestSpend(threadA, {
          amount: "10.00",
          currency: "USD",
          payee: "Shop",
          purpose: "Pay with 4111 1111 1111 1111 exp 12/29",
        }),
      );
      assert.equal(refusedSpend.reason, "card_data");
      assert.equal(refusedSpend.message, "CodeWrench doesn't store card numbers.");
      assert.equal(
        (yield* Effect.flip(
          approvals.requestSpend(threadA, {
            amount: "10.00",
            currency: "USD",
            payee: "Shop",
            purpose: "Top-up",
            link: "https://shop.example/pay?card=4111111111111111",
          }),
        )).reason,
        "card_data",
      );
      assert.notInclude(yield* dumpTables, "4111");
    }),
  ),
);

it.effect("reuses concurrent pending spend retries and sweeps expired rows at their deadline", () =>
  withHarness(() =>
    Effect.gen(function* () {
      yield* seed;
      const approvals = yield* AgentApprovals.AgentApprovals;
      const sql = yield* SqlClient.SqlClient;
      const input = {
        amount: "5",
        currency: "USD",
        payee: "Élan",
        purpose: "Top-up",
        expiresInMinutes: 1,
      };
      const [first, retry] = yield* Effect.all(
        [
          approvals.requestSpend(threadA, input),
          approvals.requestSpend(threadA, {
            ...input,
            amount: "5.00",
            payee: " éLAN ",
            currency: "usd",
          }),
        ],
        { concurrency: "unbounded" },
      );
      assert.equal(first.requestId, retry.requestId);
      const distinct = yield* Effect.all([
        approvals.requestSpend(threadB, input),
        approvals.requestSpend(threadA, { ...input, amount: "5.01" }),
        approvals.requestSpend(threadA, { ...input, currency: "EUR" }),
        approvals.requestSpend(threadA, { ...input, payee: "Other" }),
        approvals.requestSpend(threadA, { ...input, payee: "Fifth pending" }),
      ]);
      assert.equal(new Set([first, ...distinct].map((request) => request.requestId)).size, 6);
      assert.equal((yield* approvals.requestSpend(threadA, input)).requestId, first.requestId);
      yield* approvals.answer({ _tag: "spend", id: first.requestId, decision: "deny" });
      const replacement = yield* approvals.requestSpend(threadA, input);
      assert.notEqual(first.requestId, replacement.requestId);
      yield* TestClock.adjust(Duration.minutes(1));
      const fresh = yield* approvals.requestSpend(threadA, input);
      assert.notEqual(fresh.requestId, replacement.requestId);
      const expired = yield* sql`SELECT id FROM workbench_spend_requests WHERE status = 'expired'`;
      assert.lengthOf(expired, 6);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.isEmpty((yield* approvals.list).approvals);
      assert.isEmpty(yield* sql`SELECT id FROM workbench_spend_requests WHERE status = 'pending'`);
      assert.equal((yield* approvals.spendStatus(threadA, first.requestId)).status, "denied");
    }),
  ),
);

it.effect("spend approval records the owner's answer and never more", () =>
  withHarness((sent) =>
    Effect.gen(function* () {
      yield* seed;
      const approvals = yield* AgentApprovals.AgentApprovals;
      const asked = yield* approvals.requestSpend(threadA, {
        amount: "640.00",
        currency: "usd",
        payee: "County health department",
        purpose: "Health permit fee",
        link: "https://county.example/permits/123",
        expiresInMinutes: 8,
      });
      assert.equal(asked.status, "pending");
      const { approvals: cards } = yield* approvals.list;
      const card = cards.find((entry) => entry._tag === "spend");
      assert.isDefined(card);
      if (card?._tag !== "spend") return;
      assert.equal(card.amount, "640.00");
      assert.equal(card.currency, "USD");
      assert.equal(card.agentLabel, "Agent A");

      // Another agent cannot read it.
      assert.equal(
        (yield* Effect.flip(approvals.spendStatus(threadB, asked.requestId))).reason,
        "not_found",
      );
      yield* approvals.answer({
        _tag: "spend",
        id: card.id,
        decision: "approve",
        note: "Yes, use the county portal",
      });
      const status = yield* approvals.spendStatus(threadA, asked.requestId);
      assert.equal(status.status, "approved");
      assert.equal(status.ownerNote, "Yes, use the county portal");
      assert.isString(status.decidedAt);
      const told = (yield* Ref.get(sent)).map((message) => message.text).join("\n");
      assert.include(told, "approved spend request");
      assert.include(told, "it does not pay");

      // An unanswered one expires, and the owner can no longer approve it.
      const late = yield* approvals.requestSpend(threadA, {
        amount: "5",
        currency: "EUR",
        payee: "API",
        purpose: "Top-up",
        expiresInMinutes: 1,
      });
      yield* TestClock.adjust(Duration.minutes(2));
      assert.equal((yield* approvals.spendStatus(threadA, late.requestId)).status, "expired");
      assert.equal(
        yield* Effect.flip(
          approvals.answer({ _tag: "spend", id: late.requestId, decision: "approve" }),
        ).pipe(Effect.map((error) => ("reason" in error ? error.reason : ""))),
        "expired",
      );
      assert.equal(
        (yield* Effect.flip(
          approvals.requestSpend(threadA, {
            amount: "-1",
            currency: "USD",
            payee: "x",
            purpose: "x",
          }),
        )).reason,
        "invalid_amount",
      );
    }),
  ),
);

it.effect("sign in needed: a card per site, and Done resumes the agent", () =>
  withHarness((sent) =>
    Effect.gen(function* () {
      yield* seed;
      const approvals = yield* AgentApprovals.AgentApprovals;
      const asked = yield* approvals.requestSignIn(threadA, {
        url: "https://accounts.example.com/login?token=abc123&next=/home",
        tabId: "tab-7",
        wall: "two_factor",
      });
      assert.equal(asked.host, "accounts.example.com");
      assert.include(asked.ownerSees, "Open browser tab");
      const same = yield* approvals.requestSignIn(threadA, {
        url: "https://accounts.example.com/other",
      });
      assert.equal(same.requestId, asked.requestId);
      const { approvals: cards } = yield* approvals.list;
      const card = cards.find((entry) => entry._tag === "sign_in");
      if (card?._tag !== "sign_in") return assert.fail("no sign-in card");
      // The query string (which can carry tokens) is not kept.
      assert.equal(card.url, "https://accounts.example.com");
      assert.equal(card.tabId, "tab-7");
      assert.equal(card.wall, "two_factor");
      yield* approvals.answer({ _tag: "sign_in", id: card.id, decision: "done" });
      assert.include(
        (yield* Ref.get(sent)).map((message) => message.text).join("\n"),
        "pressed Done on the sign-in card for accounts.example.com",
      );
      assert.equal((yield* approvals.list).approvals.length, 0);
      assert.equal(
        (yield* Effect.flip(approvals.requestSignIn(threadA, { url: "javascript:alert(1)" })))
          .reason,
        "invalid_url",
      );
      assert.notInclude(yield* dumpTables, "abc123");
    }),
  ),
);

it.effect("a sign-in card nobody answers expires after a day, and asking again renews it", () =>
  withHarness(() =>
    Effect.gen(function* () {
      yield* seed;
      const approvals = yield* AgentApprovals.AgentApprovals;
      const first = yield* approvals.requestSignIn(threadA, {
        url: "https://old.example.com/login",
      });
      yield* TestClock.adjust(Duration.hours(20));
      const renewed = yield* approvals.requestSignIn(threadA, { url: "https://old.example.com/x" });
      assert.equal(renewed.requestId, first.requestId);
      yield* TestClock.adjust(Duration.hours(20));
      assert.equal((yield* approvals.list).approvals.length, 1);
      yield* TestClock.adjust(Duration.hours(5));
      assert.equal((yield* approvals.list).approvals.length, 0);
      const again = yield* approvals.requestSignIn(threadA, {
        url: "https://old.example.com/login",
      });
      assert.notEqual(again.requestId, first.requestId);
    }),
  ),
);

it.effect("threads asking for the same site share one card; other sites stay apart", () =>
  withHarness((sent) =>
    Effect.gen(function* () {
      yield* seed;
      const approvals = yield* AgentApprovals.AgentApprovals;
      const secrets = yield* AgentSecrets.AgentSecrets;
      const first = yield* approvals.requestSignIn(threadA, {
        url: "https://zoom.example.com/signin",
      });
      const second = yield* approvals.requestSignIn(threadB, { url: "https://zoom.example.com/" });
      yield* approvals.requestSignIn(threadB, { url: "https://other.example.com/login" });
      assert.notEqual(first.requestId, second.requestId);
      const { approvals: cards } = yield* approvals.list;
      const signIns = cards.filter((entry) => entry._tag === "sign_in");
      assert.equal(signIns.length, 2);
      const shared = signIns.find((entry) => entry.host === "zoom.example.com");
      if (shared?._tag !== "sign_in") return assert.fail("no shared card");
      assert.equal(shared.id, first.requestId);
      assert.deepEqual(shared.alsoThreadIds, [threadB]);
      const other = signIns.find((entry) => entry.host === "other.example.com");
      if (other?._tag !== "sign_in") return assert.fail("no card for the other site");
      assert.isUndefined(other.alsoThreadIds);
      yield* approvals.answer({ _tag: "sign_in", id: shared.id, decision: "done" });
      // Both conversations are told; the other site's card is untouched.
      const texts = (yield* Ref.get(sent)).map((message) => message.text);
      assert.equal(texts.filter((text) => text.includes("zoom.example.com")).length, 2);
      assert.isFalse(yield* secrets.signInPending(threadA));
      assert.isTrue(yield* secrets.signInPending(threadB));
      assert.equal((yield* approvals.list).approvals.length, 1);
      // Answering a card that is already resolved still fails clearly.
      assert.equal(
        (yield* Effect.flip(approvals.answer({ _tag: "sign_in", id: shared.id, decision: "done" })))
          .reason,
        "resolved",
      );
    }),
  ),
);

it.effect("with the shared browser on, every sign-in card sends the owner there", () =>
  withHarness(
    (sent) =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const approvals = yield* AgentApprovals.AgentApprovals;
        const onComputer = yield* approvals.requestSignIn(threadA, {
          url: "https://www.instagram.com/accounts/login",
          computer: true,
        });
        // Preview tools open web addresses in the shared browser, so its tab counts too.
        const inTab = yield* approvals.requestSignIn(threadB, {
          url: "https://www.instagram.com/",
          tabId: "tab-1",
        });
        for (const asked of [onComputer, inTab]) {
          assert.include(asked.ownerSees, "the shared browser in the side panel");
          assert.include(asked.ownerSees, "name that browser");
        }

        // A card raised before the switch went on follows it, with nothing rewritten.
        yield* sql`UPDATE workbench_sign_in_requests SET computer_agent_id = 'agent-a'
          WHERE id = ${onComputer.requestId}`;
        const { approvals: cards } = yield* approvals.list;
        const card = cards.find((entry) => entry._tag === "sign_in");
        if (card?._tag !== "sign_in") return assert.fail("no sign-in card");
        assert.equal(cards.filter((entry) => entry._tag === "sign_in").length, 1);
        assert.equal(card.computerAgentId, "shared-browser");
        assert.deepEqual(card.alsoThreadIds, [threadB]);
        const stored = yield* sql<{ readonly computer_agent_id: string | null }>`
          SELECT computer_agent_id FROM workbench_sign_in_requests
          WHERE id = ${onComputer.requestId}`;
        assert.equal(stored[0]?.computer_agent_id, "agent-a");

        yield* approvals.answer({ _tag: "sign_in", id: card.id, decision: "done" });
        const texts = (yield* Ref.get(sent)).map((message) => message.text);
        assert.equal(texts.filter((text) => text.includes("the shared browser")).length, 2);
        assert.equal((yield* approvals.list).approvals.length, 0);
      }),
    true,
  ),
);

it.effect("a card closes itself once its browser is past the sign-in page", () =>
  withHarness((sent) =>
    Effect.gen(function* () {
      yield* seed;
      const approvals = yield* AgentApprovals.AgentApprovals;
      const secrets = yield* AgentSecrets.AgentSecrets;
      const onComputer = yield* approvals.requestSignIn(threadA, {
        url: "https://portal.example.com/login",
        computer: true,
      });
      // A device's own tab is out of the server's sight: that card still needs Done.
      yield* approvals.requestSignIn(threadB, {
        url: "https://mail.example.com/login",
        tabId: "tab-1",
      });
      const watchable = yield* approvals.watchableSignIns;
      assert.deepEqual(watchable, [
        {
          id: onComputer.requestId,
          threadId: threadA,
          host: "portal.example.com",
          computerAgentId: "agent-a",
        },
      ]);
      assert.isTrue(yield* secrets.signInPending(threadA));
      assert.isTrue(yield* approvals.closeSignedIn(onComputer.requestId));
      // The browser tools are free again, and the agent is told to look and carry on.
      assert.isFalse(yield* secrets.signInPending(threadA));
      const told = (yield* Ref.get(sent)).map((message) => message.text).join("\n");
      assert.include(told, "closed by itself");
      assert.include(told, "your computer's browser is past the sign-in page");
      assert.notInclude(told, "pressed Done");
      // Only once: a card already closed is not closed again.
      assert.isFalse(yield* approvals.closeSignedIn(onComputer.requestId));
      assert.equal((yield* Ref.get(sent)).length, 1);
      assert.deepEqual(yield* approvals.watchableSignIns, []);
      assert.isTrue(yield* secrets.signInPending(threadB));
    }),
  ),
);

it.effect("with the shared browser on, every waiting card is watched there", () =>
  withHarness(
    () =>
      Effect.gen(function* () {
        yield* seed;
        const approvals = yield* AgentApprovals.AgentApprovals;
        yield* approvals.requestSignIn(threadB, {
          url: "https://mail.example.com/login",
          tabId: "tab-1",
        });
        const watchable = yield* approvals.watchableSignIns;
        assert.deepEqual(
          watchable.map((card) => card.computerAgentId),
          ["shared-browser"],
        );
      }),
    true,
  ),
);

it.effect("sign in needed on the agent's computer points the card at its live view", () =>
  withHarness((sent) =>
    Effect.gen(function* () {
      yield* seed;
      const approvals = yield* AgentApprovals.AgentApprovals;
      const asked = yield* approvals.requestSignIn(threadA, {
        url: "https://mail.example.com/login",
        tabId: "ignored-when-on-computer",
        computer: true,
      });
      assert.include(asked.ownerSees, "Open live view");
      const { approvals: cards } = yield* approvals.list;
      const card = cards.find((entry) => entry._tag === "sign_in");
      if (card?._tag !== "sign_in") return assert.fail("no sign-in card");
      assert.equal(card.computerAgentId, card.agentId);
      assert.equal(card.tabId, null);
      yield* approvals.answer({ _tag: "sign_in", id: card.id, decision: "done" });
      const told = (yield* Ref.get(sent)).map((message) => message.text).join("\n");
      // Done is the owner's word, not proof: the agent looks at the page before relying on it.
      assert.include(told, "check the page your computer's browser is on");
      assert.notInclude(told, "finished signing in");
    }),
  ),
);

it.effect("rotate opens the ordinary secret prompt for a new value", () =>
  withHarness(() =>
    Effect.gen(function* () {
      const secretId = yield* seed;
      const secrets = yield* AgentSecrets.AgentSecrets;
      const request = yield* secrets.rotate({ secretId });
      assert.equal(request.name, "OPENROUTER_API_KEY");
      assert.isTrue(request.replaces);
      assert.equal(request.threadId, threadA);
      // Asking twice is the same request.
      assert.equal((yield* secrets.rotate({ secretId })).id, request.id);
      const { requests } = yield* secrets.listRequests;
      assert.deepEqual(
        requests.map((entry) => entry.id),
        [request.id],
      );
      yield* secrets.provide({ requestId: request.id, value: Redacted.make("sk_live_rotated-77") });
      const typed = yield* secrets.useForTyping({
        agentId: "agent-a",
        name: "OPENROUTER_API_KEY",
        threadId: threadA,
      });
      assert.equal(Redacted.value(typed.value), "sk_live_rotated-77");
    }),
  ),
);

it.effect("no value reaches an RPC response, a log, a span, the use log or an error", () =>
  withHarness(() =>
    Effect.gen(function* () {
      const secretId = yield* seed;
      const secrets = yield* AgentSecrets.AgentSecrets;
      const approvals = yield* AgentApprovals.AgentApprovals;
      const spans: Array<Tracer.NativeSpan> = [];
      const logs: Array<string> = [];
      const responses: Array<unknown> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const logger = Logger.make(({ message }) => {
        logs.push(show(message));
      });
      const rpc = <A, E>(method: string, effect: Effect.Effect<A, E>) =>
        observeRpcEffect(method, effect, { "rpc.aggregate": "agents" }).pipe(
          Effect.tap((value) => Effect.sync(() => responses.push(value))),
        );
      yield* Effect.gen(function* () {
        yield* rpc(
          WS_METHODS.agentAccountsGrant,
          secrets.grant({ secretId, grantee: { kind: "agent", id: "agent-b" } }),
        );
        yield* rpc(
          WS_METHODS.agentAccountsSetPolicy,
          secrets.setPolicy({ secretId, policy: "ask" }),
        );
        const pending = yield* Effect.flip(
          secrets.useFile({
            agentId: "agent-b",
            name: "OPENROUTER_API_KEY",
            threadId: threadB,
            purpose: "rank check",
          }),
        );
        logs.push(pending.message);
        yield* rpc(
          WS_METHODS.agentApprovalsAnswer,
          approvals.answer({
            _tag: "secret_use",
            id: pending.requestId ?? "",
            decision: "allow_once",
          }),
        );
        yield* secrets.useFile({
          agentId: "agent-b",
          name: "OPENROUTER_API_KEY",
          threadId: threadB,
        });
        yield* rpc(WS_METHODS.agentAccountsList, secrets.accounts);
        yield* rpc(WS_METHODS.agentAccountsRotate, secrets.rotate({ secretId }));
        const firstList = yield* Stream.runHead(
          observeRpcStream(WS_METHODS.agentApprovalsSubscribe, approvals.subscribe, {
            "rpc.aggregate": "agents",
          }),
        );
        responses.push(firstList);
        const refused = yield* Effect.exit(
          rpc(
            WS_METHODS.agentSecretsSet,
            secrets.set({
              agentId: "agent-a",
              name: "CARD",
              label: "x",
              kind: "other",
              value: Redacted.make("4111 1111 1111 1111"),
            }),
          ),
        );
        assert.isTrue(Exit.isFailure(refused));
        logs.push(Cause.pretty((refused as Exit.Failure<unknown, unknown>).cause));
      }).pipe(Effect.withTracer(tracer), Effect.provide(Logger.layer([logger])));

      assert.isAbove(spans.length, 0);
      assert.isAbove(responses.length, 4);
      const everything = show({
        spans: spans.map((span) => ({
          name: span.name,
          attributes: [...span.attributes.entries()],
          events: span.events,
          status: span.status,
        })),
        logs,
        responses,
        tables: yield* dumpTables,
      });
      assert.notInclude(everything, NEEDLE);
      assert.notInclude(everything, "4111 1111");
    }),
  ),
);

it.effect("review fixes: a revoke racing in-flight uses leaves no file behind", () =>
  withHarness(() =>
    Effect.gen(function* () {
      const secretId = yield* seed;
      const secrets = yield* AgentSecrets.AgentSecrets;
      const use = { agentId: "agent-a", name: "OPENROUTER_API_KEY", threadId: threadA };
      const path = yield* secrets.useFile(use);
      const calls = Effect.forEach(
        Array.from({ length: 20 }, (_, index) => index),
        () => Effect.exit(secrets.useFile(use)),
        { concurrency: "unbounded" },
      );
      yield* Effect.all(
        [calls, secrets.revoke({ secretId, grantee: { kind: "owner", id: "agent-a" } })],
        { concurrency: "unbounded" },
      );
      assert.isFalse(yield* fileExists(path));
      assert.equal(yield* reasonOf(secrets.useFile(use)), "not_granted");
    }),
  ),
);

it.effect(
  "review fixes: a new value never refreshes a revoked or ask-each-time file, and ends allowances",
  () =>
    withHarness(() =>
      Effect.gen(function* () {
        const secretId = yield* seed;
        const secrets = yield* AgentSecrets.AgentSecrets;
        const approvals = yield* AgentApprovals.AgentApprovals;
        const fs = yield* FileSystem.FileSystem;
        const use = { agentId: "agent-a", name: "OPENROUTER_API_KEY", threadId: threadA };
        const path = yield* secrets.useFile(use);
        yield* secrets.revoke({ secretId, grantee: { kind: "owner", id: "agent-a" } });
        // A file planted at the known path does not receive the new value.
        yield* fs.writeFileString(path, "planted");
        yield* secrets.set({
          agentId: "agent-a",
          name: "OPENROUTER_API_KEY",
          label: "OpenRouter",
          kind: "api_key",
          value: Redacted.make("sk_live_second-value-31337"),
        });
        assert.isFalse(yield* fileExists(path));

        // An allowance given for the old value ends when the value changes.
        yield* secrets.grant({ secretId, grantee: { kind: "owner", id: "agent-a" } });
        yield* secrets.setPolicy({ secretId, policy: "ask" });
        const pending = yield* Effect.flip(secrets.useFile(use));
        yield* approvals.answer({
          _tag: "secret_use",
          id: pending.requestId ?? "",
          decision: "allow_task",
        });
        yield* secrets.useForTyping(use);
        const request = yield* secrets.rotate({ secretId });
        yield* secrets.provide({
          requestId: request.id,
          value: Redacted.make("sk_live_third-value-4242"),
        });
        assert.equal(yield* reasonOf(secrets.useForTyping(use)), "approval_pending");
      }),
    ),
);

it.effect(
  "review fixes: agent text with card data is refused, held values are masked, URLs lose tokens",
  () =>
    withHarness(() =>
      Effect.gen(function* () {
        const secretId = yield* seed;
        const secrets = yield* AgentSecrets.AgentSecrets;
        const approvals = yield* AgentApprovals.AgentApprovals;
        const use = { agentId: "agent-a", name: "OPENROUTER_API_KEY", threadId: threadA };
        assert.equal(
          yield* reasonOf(secrets.useFile({ ...use, purpose: "pay with 4111 1111 1111 1111" })),
          "card_data",
        );
        const request = (overrides: { label?: string; reason?: string }) =>
          secrets.createRequest({
            agentId: "agent-a",
            threadId: threadA,
            name: "OTHER_KEY",
            label: overrides.label ?? "Other",
            reason: overrides.reason ?? "Needed",
            kind: "api_key",
            replace: false,
          });
        assert.equal(yield* reasonOf(request({ label: "card 4111111111111111" })), "card_data");
        assert.equal(yield* reasonOf(request({ reason: "card 5555 5555 5555 4444" })), "card_data");
        // A value the agent holds, written into its own words, is masked before it is stored.
        yield* secrets.setPolicy({ secretId, policy: "ask" });
        yield* Effect.flip(secrets.useFile({ ...use, purpose: `use ${VALUE} for the check` }));
        yield* request({ reason: `the old one was ${VALUE}` });
        const spend = yield* approvals.requestSpend(threadA, {
          amount: "5.00",
          currency: "USD",
          payee: `Shop ${VALUE}`,
          purpose: "Top-up",
          link: "https://shop.example/checkout/abc?session=cs_live_123#frag",
        });
        const signIn = yield* approvals.requestSignIn(threadA, {
          url: "https://pay.example.com/reset/secret-path-token-XYZ?code=1",
        });
        const { approvals: cards } = yield* approvals.list;
        const spendCard = cards.find((card) => card.id === spend.requestId);
        const signInCard = cards.find((card) => card.id === signIn.requestId);
        assert.equal(
          spendCard?._tag === "spend" ? spendCard.link : null,
          "https://shop.example/checkout/abc",
        );
        assert.equal(spendCard?._tag === "spend" ? spendCard.payee : null, "Shop [secret]");
        assert.equal(
          signInCard?._tag === "sign_in" ? signInCard.url : null,
          "https://pay.example.com",
        );
        const tables = yield* dumpTables;
        assert.notInclude(tables, NEEDLE);
        assert.notInclude(tables, "secret-path-token");
        assert.notInclude(tables, "cs_live_123");
        assert.include(tables, "[secret]");
      }),
    ),
);

it.effect("review fixes: a shared key cannot be replaced by the agent it is shared with", () =>
  withHarness(() =>
    Effect.gen(function* () {
      const secretId = yield* seed;
      const secrets = yield* AgentSecrets.AgentSecrets;
      yield* secrets.grant({ secretId, grantee: { kind: "agent", id: "agent-b" } });
      yield* secrets.setPolicy({ secretId, policy: "ask" });
      assert.equal(
        yield* reasonOf(
          secrets.createRequest({
            agentId: "agent-b",
            threadId: threadB,
            name: "OPENROUTER_API_KEY",
            label: "OpenRouter",
            reason: "it stopped working",
            kind: "api_key",
            replace: true,
          }),
        ),
        "shared_secret",
      );
    }),
  ),
);

it.effect("review fixes: a denial holds across conversations and secret_request", () =>
  withHarness(() =>
    Effect.gen(function* () {
      const secretId = yield* seed;
      const secrets = yield* AgentSecrets.AgentSecrets;
      const approvals = yield* AgentApprovals.AgentApprovals;
      yield* secrets.setPolicy({ secretId, policy: "ask" });
      const use = { agentId: "agent-a", name: "OPENROUTER_API_KEY", threadId: threadA };
      const pending = yield* Effect.flip(secrets.useFile(use));
      yield* approvals.answer({
        _tag: "secret_use",
        id: pending.requestId ?? "",
        decision: "deny",
      });
      assert.equal(
        yield* reasonOf(secrets.useFile({ ...use, threadId: threadA2 })),
        "approval_denied",
      );
      assert.equal(
        yield* reasonOf(
          secrets.createRequest({
            agentId: "agent-a",
            threadId: threadA2,
            name: "OPENROUTER_API_KEY",
            label: "x",
            reason: "x",
            kind: "api_key",
            replace: false,
          }),
        ),
        "approval_denied",
      );
      assert.equal((yield* approvals.list).approvals.length, 0);
    }),
  ),
);

it.effect(
  "review fixes: masking outlives a revoke, the site check spends nothing, sign-in pauses the browser",
  () =>
    withHarness(() =>
      Effect.gen(function* () {
        const secretId = yield* seed;
        const secrets = yield* AgentSecrets.AgentSecrets;
        const approvals = yield* AgentApprovals.AgentApprovals;
        yield* secrets.grant({ secretId, grantee: { kind: "agent", id: "agent-b" } });
        yield* secrets.useFile({
          agentId: "agent-b",
          name: "OPENROUTER_API_KEY",
          threadId: threadB,
        });
        yield* secrets.revoke({ secretId, grantee: { kind: "agent", id: "agent-b" } });
        assert.equal((yield* secrets.valuesForThread(threadB)).length, 1);

        // Reading the allowed sites asks nobody and logs nothing.
        yield* secrets.setPolicy({ secretId, policy: "ask" });
        const before = (yield* outcomes).length;
        const origins = yield* secrets.typingOrigins({
          agentId: "agent-a",
          name: "OPENROUTER_API_KEY",
          threadId: threadA,
        });
        assert.deepEqual(origins, []);
        assert.equal((yield* outcomes).length, before);
        assert.equal((yield* approvals.list).approvals.length, 0);

        assert.isFalse(yield* secrets.signInPending(threadA));
        const card = yield* approvals.requestSignIn(threadA, {
          url: "https://accounts.example.com",
        });
        assert.isTrue(yield* secrets.signInPending(threadA));
        assert.isFalse(yield* secrets.signInPending(threadB));
        yield* approvals.answer({ _tag: "sign_in", id: card.requestId, decision: "done" });
        assert.isFalse(yield* secrets.signInPending(threadA));
      }),
    ),
);

it.effect(
  "enriches spend, sign-in, secret-use approvals, and secret requests with thread context",
  () =>
    withHarness(() =>
      Effect.gen(function* () {
        const secretId = yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const approvals = yield* AgentApprovals.AgentApprovals;
        const secrets = yield* AgentSecrets.AgentSecrets;

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${threadA}, ${projectA}, 'Renew Cloudflare Domain', 'codex', 'full-access', 'default',
            NULL, '2026-10-04T00:00:00.000Z', '2026-10-04T00:00:00.000Z', NULL, NULL, '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-ctx-1', ${threadA}, NULL, NULL, 'assistant', 0,
            '2026-10-04T00:01:00.000Z', '2026-10-04T00:01:00.000Z',
            '{"text":"**Cloudflare** renewal is ready; waiting on your approval."}'
          )
        `;

        yield* secrets.setPolicy({ secretId, policy: "ask" });
        yield* Effect.flip(
          secrets.useFile({
            agentId: "agent-a",
            name: "OPENROUTER_API_KEY",
            threadId: threadA,
            purpose: "Renew DNS records",
          }),
        );
        yield* secrets.createRequest({
          agentId: "agent-a",
          threadId: threadA,
          name: "NEW_WEBHOOK_KEY",
          label: "Webhook key",
          reason: "Needed to verify billing hooks.",
          kind: "api_key",
          replace: false,
        });
        yield* approvals.requestSpend(threadA, {
          amount: "12.00",
          currency: "USD",
          payee: "Cloudflare",
          purpose: "Renew domain for 1 year",
        });
        yield* approvals.requestSignIn(threadA, {
          url: "https://dash.cloudflare.com/login",
        });

        const { approvals: cards } = yield* approvals.list;
        const spend = cards.find((entry) => entry._tag === "spend");
        const signIn = cards.find((entry) => entry._tag === "sign_in");
        const secretUse = cards.find((entry) => entry._tag === "secret_use");
        for (const card of [spend, signIn, secretUse]) {
          assert.equal(card?.threadTitle, "Renew Cloudflare Domain");
          assert.equal(
            card?.latestAssistantPreview,
            "Cloudflare renewal is ready; waiting on your approval.",
          );
        }

        const { requests } = yield* secrets.listRequests;
        assert.equal(requests[0]?.threadTitle, "Renew Cloudflare Domain");
        assert.equal(
          requests[0]?.latestAssistantPreview,
          "Cloudflare renewal is ready; waiting on your approval.",
        );
      }),
    ),
);

it.effect("auto-closes orphaned sign-in requests when their thread was hard-deleted", () =>
  Effect.gen(function* () {
    const sent = yield* Ref.make<ReadonlyArray<SentMessage>>([]);
    const missingThreads = new Set<string>();
    const failingThreads = new Set<string>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* seed;
        const approvals = yield* AgentApprovals.AgentApprovals;
        const sql = yield* SqlClient.SqlClient;

        const deletedCard = yield* approvals.requestSignIn(threadA, {
          url: "https://deleted.example.com/login",
        });
        const transientCard = yield* approvals.requestSignIn(threadB, {
          url: "https://transient.example.com/login",
        });
        assert.equal((yield* approvals.list).approvals.length, 2);

        missingThreads.add(threadA);
        failingThreads.add(threadB);

        const remaining = (yield* approvals.list).approvals;
        assert.equal(remaining.length, 1);
        assert.equal(remaining[0]?.id, transientCard.requestId);

        const rows = yield* sql<{
          readonly id: string;
          readonly status: string;
          readonly closed_reason: string | null;
          readonly resolved_at: string | null;
        }>`SELECT id, status, closed_reason, resolved_at FROM workbench_sign_in_requests`;
        const deletedRow = rows.find((row) => row.id === deletedCard.requestId);
        const transientRow = rows.find((row) => row.id === transientCard.requestId);
        assert.equal(deletedRow?.status, "dismissed");
        assert.equal(deletedRow?.closed_reason, "Closed: Thread Removed");
        assert.isString(deletedRow?.resolved_at);
        assert.equal(transientRow?.status, "pending");
      }).pipe(Effect.provide(makeLayer(sent, false, { missingThreads, failingThreads }))),
    );
  }),
);
