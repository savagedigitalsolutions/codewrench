import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as KnowledgeBase from "../knowledge/KnowledgeBaseService.ts";
import { SettlementKnowledgeBaseConfig } from "../orchestration-v2/SettlementKnowledgeBase.ts";
import {
  asksForPrivate,
  findKnowledgePage,
  isPrivateContent,
  isPrivateMessage,
  isPrivatePath,
  type KnowledgeLookupResult,
} from "./voiceKnowledgeLookup.ts";

/** A real knowledge base on disk, searched through the real service. */
const lookupIn = (
  files: Readonly<Record<string, string>>,
  links: Readonly<Record<string, string>> = {},
  change: (
    real: KnowledgeBase.KnowledgeBaseServiceShape,
  ) => Partial<KnowledgeBase.KnowledgeBaseServiceShape> = () => ({}),
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "voice-kb-" });
    for (const [name, content] of Object.entries(files)) {
      yield* fileSystem.makeDirectory(path.dirname(path.join(root, name)), { recursive: true });
      yield* fileSystem.writeFileString(path.join(root, name), content);
    }
    for (const [name, target] of Object.entries(links)) {
      yield* fileSystem.makeDirectory(path.dirname(path.join(root, name)), { recursive: true });
      yield* fileSystem.symlink(path.join(root, target), path.join(root, name));
    }
    const knowledge = yield* KnowledgeBase.KnowledgeBaseService.pipe(
      Effect.provide(
        KnowledgeBase.layer.pipe(
          Layer.provide(NodeServices.layer),
          Layer.provide(
            Layer.succeed(SettlementKnowledgeBaseConfig, { directory: root, syncCommand: "" }),
          ),
        ),
      ),
    );
    const changed = { ...knowledge, ...change(knowledge) };
    return (topic: string) =>
      findKnowledgePage({ knowledge: changed, fileSystem, path, root }, topic);
  });

const pageOf = (result: KnowledgeLookupResult) =>
  result.kind === "found" ? result.page : undefined;

describe("private pages", () => {
  it("judges a path by every part of it", () => {
    for (const path of [
      "finance/debt-plan.md",
      "wiki/finance/plan.md",
      "wiki/household-budget.md",
      ".secrets/credentials.env",
      "wiki/portal-credentials.md",
      "agent-state/box--finance-admin.md",
      "playbooks/api-keys.md",
      "wiki/crew-pay.md",
      "wiki/editor-rates.md",
      "wiki/StaffPayouts.md",
      "wiki/salaries.md",
      "wiki/server-access.md",
      "playbooks/ssh.md",
      "02-workflows/deploy_key.md",
      "playbooks/portal-login.md",
      "playbooks/log-in-steps.md",
      "wiki/PortalLogins.md",
    ])
      assert.isTrue(isPrivatePath(path), path);
    for (const path of [
      "wiki/refund-policy.md",
      "playbooks/gallery-launch.md",
      "wiki/keyword-research.md",
      "wiki/payment-page-design.md",
      "wiki/accessibility.md",
      "wiki/monkey-park.md",
      "wiki/blogin-tool.md",
      "wiki/crew-schedule.md",
    ])
      assert.isFalse(isPrivatePath(path), path);
  });

  it("judges a page by what it says", () => {
    assert.isTrue(isPrivateContent("Checking account balance and the credit card balance today."));
    assert.isTrue(isPrivateContent("---\ntags: [finance]\n---\nPlan"));
    assert.isTrue(isPrivateContent("Portal password: Winter!2026x"));
    assert.isFalse(isPrivateContent("Clients can pay by bank transfer. Refunds take five days."));
  });

  it("holds back a message for one household-money term, where a page needs two", () => {
    for (const text of [
      "The mortgage went out this morning.",
      "Your net worth is up.",
      "Crew pay is set for Friday.",
    ]) {
      assert.isTrue(isPrivateMessage(text), text);
      assert.isFalse(isPrivateContent(text), text);
    }
    assert.isFalse(isPrivateMessage("The payment page is live and clients can pay by card."));
  });

  it("knows when the question itself is private", () => {
    for (const topic of [
      "household budget",
      "portal password",
      "finance plan",
      "crew pay",
      "the editor's day rate",
      "ssh setup",
    ])
      assert.isTrue(asksForPrivate(topic), topic);
    for (const topic of ["refund policy", "how clients pay", "keyword research"])
      assert.isFalse(asksForPrivate(topic), topic);
  });
});

it.layer(NodeServices.layer)("findKnowledgePage", (it) => {
  it.effect("finds an allowed page and the part that answers", () =>
    Effect.gen(function* () {
      const find = yield* lookupIn({
        "wiki/refund-policy.md":
          "# Refund Policy\n\nIntro words.\n\n## Refund Window\n\nRefunds are paid within ten days.\nPIN: 4471\n",
      });
      const page = pageOf(yield* find("refund window"));
      assert.strictEqual(page?.path, "wiki/refund-policy.md");
      assert.include(page!.text, "within ten days");
      assert.notInclude(page!.text, "4471");
      assert.strictEqual((yield* find("submarine maintenance")).kind, "none");
    }),
  );

  it.effect("tells a search that ran out of time, or broke, from one that found nothing", () =>
    Effect.gen(function* () {
      const files = { "wiki/refund-policy.md": "# Refund Policy\n\nRefunds take ten days.\n" };
      const run = (find: (topic: string) => ReturnType<typeof findKnowledgePage>, topic: string) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(find(topic));
          // Real files answer in real time; only the stuck folder waits on the test clock.
          yield* TestClock.withLive(Effect.sleep("1 second"));
          yield* TestClock.adjust("2 seconds");
          return yield* Fiber.join(fiber);
        });
      const oneStuck = yield* lookupIn(files, {}, (real) => ({
        search: (input) => (input.prefix === "playbooks" ? Effect.never : real.search(input)),
      }));
      assert.strictEqual((yield* run(oneStuck, "submarine maintenance")).kind, "slow");
      assert.strictEqual((yield* run(oneStuck, "refund policy")).kind, "found");
      // Every folder stuck and no disk to look at: still slow, never "couldn't reach it".
      const allStuck = (topic: string) =>
        Effect.gen(function* () {
          return yield* findKnowledgePage(
            {
              knowledge: { search: () => Effect.never } as never,
              fileSystem: yield* FileSystem.FileSystem,
              path: yield* Path.Path,
              root: "/no/such/folder",
            },
            topic,
          );
        }).pipe(Effect.provide(NodeServices.layer));
      assert.strictEqual((yield* run(allStuck, "refund policy")).kind, "slow");
      const broken = yield* lookupIn(files, {}, () => ({
        search: () => Effect.fail("disk") as never,
      }));
      assert.strictEqual((yield* broken("refund policy")).kind, "failed");
    }),
  );

  it.effect(
    "never finds or reads a finance or secrets page, by folder, name, link or content",
    () =>
      Effect.gen(function* () {
        const debt = "# Zebra Plan\n\nThe zebra balance is 9,000 dollars.\n";
        const find = yield* lookupIn(
          {
            "wiki/zebra-care.md": "# Zebra Care\n\nFeed the zebra at noon.\n",
            "finance/zebra-plan.md": debt,
            ".secrets/zebra-plan.md": debt,
            "clients/zebra-plan.md": debt,
            "zebra-plan.md": debt,
            "wiki/finance/zebra-plan.md": debt,
            "wiki/zebra-household-budget.md": debt,
            "wiki/zebra-notes.md":
              "# Zebra Notes\n\nZebra plan: checking account at 200, credit card balance at 9,000.\n",
            "playbooks/zebra-login.md": "# Zebra Login\n\nZebra plan password: Winter!2026x\n",
          },
          { "wiki/zebra-overview.md": "finance/zebra-plan.md", "playbooks/zebra": "finance" },
        );
        // The one open page proves the search works; nothing else about zebras may ever come back.
        assert.strictEqual(pageOf(yield* find("zebra care"))?.path, "wiki/zebra-care.md");
        for (const topic of [
          "zebra plan",
          "zebra balance",
          "zebra notes",
          "zebra login",
          "zebra",
        ]) {
          const page = pageOf(yield* find(topic));
          assert.include([undefined, "wiki/zebra-care.md"], page?.path, topic);
          assert.notMatch(page?.text ?? "", /9,000|Winter/);
        }
      }),
  );
});
