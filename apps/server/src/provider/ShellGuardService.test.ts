import { assert, describe, it } from "@effect/vitest";

import { ShellGuardService, evaluateFileWrite, evaluateShellCommand } from "./ShellGuardService.ts";

const WORKTREE_CWD = "/home/developer/github/workbench--worktrees/feat-guard";
const MAIN_CHECKOUT = "/home/developer/github/workbench";
const HOME_DIR = "/home/developer";

describe("ShellGuardService", () => {
  describe("worktree and protected-path bounds (file writes)", () => {
    it("allows file writes inside the assigned worktree", () => {
      assert.deepStrictEqual(
        evaluateFileWrite(`${WORKTREE_CWD}/apps/server/src/index.ts`, {
          workspaceCwd: WORKTREE_CWD,
          homeDir: HOME_DIR,
        }),
        { decision: "allow" },
      );
      assert.deepStrictEqual(
        evaluateFileWrite("apps/server/src/provider/ShellGuardService.ts", {
          workspaceCwd: WORKTREE_CWD,
          homeDir: HOME_DIR,
        }),
        { decision: "allow" },
      );
    });

    it("blocks file writes to the main checkout outside an assigned worktree", () => {
      const verdict = evaluateFileWrite(`${MAIN_CHECKOUT}/apps/server/src/index.ts`, {
        workspaceCwd: WORKTREE_CWD,
        homeDir: HOME_DIR,
      });
      assert.equal(verdict.decision, "deny");
      if (verdict.decision === "deny") {
        assert.equal(verdict.rule, "worktree-bounds");
        assert.include(verdict.reason, MAIN_CHECKOUT);
      }
    });

    it("blocks relative traversal from worktree into main checkout", () => {
      const verdict = evaluateFileWrite("../../workbench/CLAUDE.md", {
        workspaceCwd: WORKTREE_CWD,
        homeDir: HOME_DIR,
      });
      assert.equal(verdict.decision, "deny");
      if (verdict.decision === "deny") {
        assert.equal(verdict.rule, "worktree-bounds");
      }
    });

    it("blocks file writes targeting active cw-release-* directories", () => {
      const verdict = evaluateFileWrite(
        "/home/developer/worktrees/cw-release-20261101/apps/server/src/index.ts",
        {
          workspaceCwd: "/home/developer/worktrees/cw-release-20261101",
          homeDir: HOME_DIR,
        },
      );
      assert.equal(verdict.decision, "deny");
      if (verdict.decision === "deny") {
        assert.equal(verdict.rule, "protected-path");
        assert.include(verdict.reason, "cw-release-*");
      }
    });

    it("blocks file writes targeting ~/.codewrench/userdata/statev2.sqlite and WAL/SHM sidecars", () => {
      for (const target of [
        "~/.codewrench/userdata/statev2.sqlite",
        "/home/developer/.codewrench/userdata/statev2.sqlite",
        "/home/developer/.codewrench/userdata/statev2.sqlite-wal",
        "/home/developer/.codewrench/userdata/statev2.sqlite-shm",
        "$HOME/.t3/userdata/statev2.sqlite",
      ]) {
        const verdict = evaluateFileWrite(target, { homeDir: HOME_DIR });
        assert.equal(verdict.decision, "deny", `expected deny for ${target}`);
        if (verdict.decision === "deny") {
          assert.equal(verdict.rule, "protected-path");
          assert.include(verdict.reason, "statev2.sqlite");
        }
      }
    });

    it("blocks writes outside workspace bounds when workspaceCwd is set", () => {
      const verdict = evaluateFileWrite("/tmp/escaped.txt", {
        workspaceCwd: WORKTREE_CWD,
        homeDir: HOME_DIR,
      });
      assert.equal(verdict.decision, "deny");
      if (verdict.decision === "deny") {
        assert.equal(verdict.rule, "worktree-bounds");
      }
    });

    it("supports custom protectedPaths", () => {
      const verdict = evaluateFileWrite(`${WORKTREE_CWD}/.env.production`, {
        workspaceCwd: WORKTREE_CWD,
        protectedPaths: [`${WORKTREE_CWD}/.env.production`],
        homeDir: HOME_DIR,
      });
      assert.equal(verdict.decision, "deny");
      if (verdict.decision === "deny") {
        assert.equal(verdict.rule, "protected-path");
      }
    });
  });

  describe("destructive shell & worktree bounds (shell commands)", () => {
    it("allows ordinary development commands", () => {
      for (const command of [
        "git status",
        "git diff --stat",
        "pnpm test",
        "rm temp-file.txt",
        "git push origin feat/my-branch",
        "git push --force-with-lease origin feat/my-branch",
        "git reset --soft HEAD~1",
        `git -C ${MAIN_CHECKOUT} log -n 5`,
        `cat ${MAIN_CHECKOUT}/CLAUDE.md`,
        `cp ${MAIN_CHECKOUT}/CLAUDE.md ./CLAUDE.copy.md`,
        `cat ${MAIN_CHECKOUT}/CLAUDE.md > ./notes.md`,
      ]) {
        const verdict = ShellGuardService.evaluateShellCommand(
          { command, cwd: WORKTREE_CWD },
          { workspaceCwd: WORKTREE_CWD, homeDir: HOME_DIR },
        );
        assert.deepStrictEqual(verdict, { decision: "allow" }, `expected allow for: ${command}`);
      }
    });

    it("blocks rm -rf variants including chained commands", () => {
      for (const command of [
        "rm -rf dist",
        "rm -fr /tmp/test",
        "rm -r -f build",
        "rm --recursive --force node_modules",
        "echo cleaning && sudo rm -Rf /var/data",
      ]) {
        const verdict = evaluateShellCommand({ command });
        assert.equal(verdict.decision, "deny", `expected deny for: ${command}`);
        if (verdict.decision === "deny") {
          assert.equal(verdict.rule, "destructive-shell");
        }
      }
    });

    it("blocks git push --force, -f, and +refspec", () => {
      for (const command of [
        "git push --force origin main",
        "git push -f origin feat/test",
        "git -C /tmp/repo push origin +main",
        "git status && git push origin --force",
      ]) {
        const verdict = evaluateShellCommand({ command });
        assert.equal(verdict.decision, "deny", `expected deny for: ${command}`);
        if (verdict.decision === "deny") {
          assert.equal(verdict.rule, "destructive-shell");
        }
      }
    });

    it("blocks git reset --hard", () => {
      const verdict = evaluateShellCommand({ command: "git reset --hard HEAD~2" });
      assert.equal(verdict.decision, "deny");
      if (verdict.decision === "deny") {
        assert.equal(verdict.rule, "destructive-shell");
      }
    });

    it("blocks mutating shell commands targeting main checkout, cw-release-*, or statev2.sqlite", () => {
      const cases = [
        {
          command: `git -C ${MAIN_CHECKOUT} commit -m "oops"`,
          expectedRule: "worktree-bounds",
        },
        {
          command: `echo hacked > ${MAIN_CHECKOUT}/CLAUDE.md`,
          expectedRule: "worktree-bounds",
        },
        {
          command: `cp ./local.ts ${MAIN_CHECKOUT}/apps/server/src/local.ts`,
          expectedRule: "worktree-bounds",
        },
        {
          command: `cd ${MAIN_CHECKOUT} && git checkout main`,
          expectedRule: "worktree-bounds",
        },
        {
          command: "rm /home/developer/worktrees/cw-release-20261101/README.md",
          expectedRule: "protected-path",
        },
        {
          command: 'sqlite3 ~/.codewrench/userdata/statev2.sqlite "DELETE FROM threads;"',
          expectedRule: "protected-path",
        },
        {
          command: "echo x >> ~/.codewrench/userdata/statev2.sqlite",
          expectedRule: "protected-path",
        },
      ] as const;

      for (const testCase of cases) {
        const verdict = evaluateShellCommand(
          { command: testCase.command, cwd: WORKTREE_CWD },
          { workspaceCwd: WORKTREE_CWD, homeDir: HOME_DIR },
        );
        assert.equal(verdict.decision, "deny", `expected deny for: ${testCase.command}`);
        if (verdict.decision === "deny") {
          assert.equal(verdict.rule, testCase.expectedRule, `wrong rule for: ${testCase.command}`);
        }
      }
    });
  });

  describe("prod deploy guard", () => {
    it("blocks vercel --prod and production target variants by default", () => {
      for (const command of [
        "vercel --prod",
        "vercel deploy --prod",
        "npx vercel deploy --prod",
        "pnpm dlx vercel --target=production",
        "pnpm exec vercel deploy --target production",
      ]) {
        const verdict = evaluateShellCommand({ command }, { env: {} });
        assert.equal(verdict.decision, "deny", `expected deny for: ${command}`);
        if (verdict.decision === "deny") {
          assert.equal(verdict.rule, "prod-deploy");
        }
      }
    });

    it("allows preview vercel commands and explicit prod deploy overrides", () => {
      assert.deepStrictEqual(evaluateShellCommand({ command: "vercel deploy" }, { env: {} }), {
        decision: "allow",
      });
      assert.deepStrictEqual(
        evaluateShellCommand({ command: "vercel --prod" }, { allowProdDeploy: true, env: {} }),
        { decision: "allow" },
      );
      assert.deepStrictEqual(
        evaluateShellCommand(
          { command: "vercel deploy --prod" },
          { env: { CODEWRENCH_ALLOW_PROD_DEPLOY: "1" } },
        ),
        { decision: "allow" },
      );
    });
  });

  describe("secret-scan guard", () => {
    it("blocks git commit, git push, and gh pr create containing inline secret patterns without echoing them", () => {
      const fakeSecrets = [
        "AKIAIOSFODNN7EXAMPLE",
        "sk_live_51H9xExampleSecretKey123456",
        "sk-ant-api03-ExampleSecretKeyValue123456",
        "sk-proj-ExampleOpenAiProjectKey123456",
        "ghp_1234567890abcdefghijklmnopQRSTUV",
        "github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
      ];

      const templates = [
        (secret: string) => `git commit -m "chore: test ${secret}"`,
        (secret: string) => `git push https://user:${secret}@github.com/org/repo.git main`,
        (secret: string) => `gh pr create --title "test" --body "token=${secret}"`,
      ];

      for (const secret of fakeSecrets) {
        for (const makeCommand of templates) {
          const command = makeCommand(secret);
          const verdict = evaluateShellCommand({ command });
          assert.equal(verdict.decision, "deny", `expected deny for secret command`);
          if (verdict.decision === "deny") {
            assert.equal(verdict.rule, "secret-in-command");
            assert.notInclude(verdict.reason, secret);
          }
        }
      }
    });

    it("allows normal git commit and gh pr create commands without secrets", () => {
      assert.deepStrictEqual(
        evaluateShellCommand({ command: 'git commit -m "feat(server): add shell guard"' }),
        { decision: "allow" },
      );
      assert.deepStrictEqual(
        evaluateShellCommand({
          command:
            'gh pr create --title "feat(server): guardrails" --body "Adds ShellGuardService"',
        }),
        { decision: "allow" },
      );
    });
  });

  describe("client-send shell guard", () => {
    it("blocks raw curl sends to built-in and configured protected messaging/email endpoints", () => {
      const builtInVerdict = evaluateShellCommand({
        command:
          'curl -X POST https://public.missiveapp.com/v1/messages -H "Authorization: Bearer tok" -d \'{"body":"hi"}\'',
      });
      assert.equal(builtInVerdict.decision, "deny");
      if (builtInVerdict.decision === "deny") {
        assert.equal(builtInVerdict.rule, "client-send");
      }

      const configuredVerdict = evaluateShellCommand(
        {
          command:
            'curl -d \'{"to":"client@example.com"}\' https://mailer.internal.test/v1/dispatch',
        },
        { blockedClientSendEndpoints: ["mailer.internal.test/v1/dispatch"] },
      );
      assert.equal(configuredVerdict.decision, "deny");
      if (configuredVerdict.decision === "deny") {
        assert.equal(configuredVerdict.rule, "client-send");
      }

      const envConfiguredVerdict = evaluateShellCommand(
        {
          command: "http POST https://sms.custom.test/messages body=hello",
        },
        { env: { CODEWRENCH_GUARD_BLOCKED_CLIENT_SEND_ENDPOINTS: "sms.custom.test" } },
      );
      assert.equal(envConfiguredVerdict.decision, "deny");
      if (envConfiguredVerdict.decision === "deny") {
        assert.equal(envConfiguredVerdict.rule, "client-send");
      }
    });

    it("allows read-only GET requests, non-protected endpoints, and explicit opt-out", () => {
      assert.deepStrictEqual(
        evaluateShellCommand({
          command: "curl -f https://api.instantly.ai/api/v2/campaigns",
        }),
        { decision: "allow" },
      );
      assert.deepStrictEqual(
        evaluateShellCommand({
          command: "curl -X POST http://localhost:3000/api/health -d '{\"ping\":true}'",
        }),
        { decision: "allow" },
      );
      assert.deepStrictEqual(
        evaluateShellCommand(
          {
            command: "curl -X POST https://api.sendgrid.com/v3/mail/send -d '{}'",
          },
          { blockedClientSendEndpoints: [] },
        ),
        { decision: "allow" },
      );
    });
  });
});
