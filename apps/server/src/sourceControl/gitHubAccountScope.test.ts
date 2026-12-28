// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  GitHubAccountScopeConfig,
  type GitHubHostAccounts,
  extractGitHubTargetFromArgs,
  isGitHubRepositoryResolutionError,
  makeGitHubAccountScope,
  parseGitHubHostsYaml,
  resolveGitHubTargetFromCwd,
} from "./gitHubAccountScope.ts";

const MULTI_ACCOUNT_HOSTS = new Map<string, GitHubHostAccounts>([
  [
    "github.com",
    {
      activeUser: "savagedigitalsolutions",
      users: ["example", "savagedigitalsolutions"],
    },
  ],
  [
    "github.enterprise.test",
    {
      activeUser: "bot-a",
      users: ["bot-a", "corp-owner"],
    },
  ],
]);

describe("gitHubAccountScope", () => {
  it("parses multi-account hosts.yml metadata without retaining tokens", () => {
    const raw = `
github.com:
  users:
    example:
      oauth_token: gho_secret_one
    savagedigitalsolutions:
      oauth_token: gho_secret_two
  user: savagedigitalsolutions
  git_protocol: https
  oauth_token: gho_secret_two
github.enterprise.test:
  user: alice
  oauth_token: ghe_secret_three
`;
    const parsed = parseGitHubHostsYaml(raw);
    assert.deepStrictEqual(parsed.get("github.com"), {
      activeUser: "savagedigitalsolutions",
      users: ["example", "savagedigitalsolutions"],
    });
    assert.deepStrictEqual(parsed.get("github.enterprise.test"), {
      activeUser: "alice",
      users: ["alice"],
    });
    // Ensure no secret value is retained anywhere in parsed metadata.
    const serialized = JSON.stringify([...parsed.entries()]);
    assert.strictEqual(serialized.includes("gho_secret"), false);
    assert.strictEqual(serialized.includes("ghe_secret"), false);
  });

  it("extracts host and owner from repo flags, URLs, REST endpoints, and GraphQL queries", () => {
    assert.deepStrictEqual(
      extractGitHubTargetFromArgs(["pr", "view", "1702", "--repo", "example/studio-website"]),
      { host: "github.com", owner: "example" },
    );
    assert.deepStrictEqual(
      extractGitHubTargetFromArgs(["pr", "view", "-R", "github.enterprise.test/corp-owner/app"]),
      { host: "github.enterprise.test", owner: "corp-owner" },
    );
    assert.deepStrictEqual(
      extractGitHubTargetFromArgs([
        "pr",
        "view",
        "https://github.com/example/studio-website/pull/1702",
      ]),
      { host: "github.com", owner: "example" },
    );
    assert.deepStrictEqual(
      extractGitHubTargetFromArgs([
        "api",
        "repos/example/studio-website/actions/runs?head_sha=abc123",
      ]),
      { host: "github.com", owner: "example" },
    );
    assert.deepStrictEqual(
      extractGitHubTargetFromArgs([
        "api",
        "graphql",
        "-f",
        "owner=example",
        "-f",
        "name=workbench",
      ]),
      { host: "github.com", owner: "example" },
    );
    assert.deepStrictEqual(
      extractGitHubTargetFromArgs([
        "api",
        "graphql",
        "-f",
        'query=query { r0: repository(owner: "example", name: "a") { id } r1: repository(owner: "example", name: "b") { id } }',
      ]),
      { host: "github.com", owner: "example" },
    );
    assert.deepStrictEqual(
      extractGitHubTargetFromArgs([
        "api",
        "graphql",
        "-f",
        'query=query { r0: repository(owner: "example", name: "a") { id } r1: repository(owner: "savagedigitalsolutions", name: "b") { id } }',
      ]),
      { host: "github.com", owner: null },
    );
    assert.deepStrictEqual(
      extractGitHubTargetFromArgs(
        ["api", "graphql", "--hostname", "github.com", "--input", "-"],
        JSON.stringify({
          query:
            "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }",
          variables: { owner: "example", name: "workbench" },
        }),
      ),
      { host: "github.com", owner: "example" },
    );
  });

  it("resolves repository owner from .git/config in normal checkouts and linked worktrees", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "gh-scope-git-"));
    try {
      const repoDir = NodePath.join(tmp, "repo");
      const commonGitDir = NodePath.join(repoDir, ".git");
      NodeFS.mkdirSync(NodePath.join(commonGitDir, "worktrees", "wt1"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(commonGitDir, "config"),
        `[remote "origin"]\n\turl = git@github.com:example/codewrench.git\n`,
      );

      assert.deepStrictEqual(resolveGitHubTargetFromCwd(repoDir, "github.com"), {
        host: "github.com",
        owner: "example",
      });

      const worktreeDir = NodePath.join(tmp, "worktree");
      NodeFS.mkdirSync(NodePath.join(worktreeDir, "nested", "dir"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(commonGitDir, "worktrees", "wt1", "commondir"), "../..\n");
      NodeFS.writeFileSync(
        NodePath.join(worktreeDir, ".git"),
        `gitdir: ${NodePath.join(commonGitDir, "worktrees", "wt1")}\n`,
      );

      assert.deepStrictEqual(
        resolveGitHubTargetFromCwd(NodePath.join(worktreeDir, "nested", "dir"), "github.com"),
        { host: "github.com", owner: "example" },
      );
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.effect(
    "injects owner-matched GH_TOKEN when active account differs and caches within TTL",
    () =>
      Effect.gen(function* () {
        const fetchToken = vi.fn(({ user }: { host: string; user: string }) =>
          Effect.succeed(`token-for-${user}`),
        );
        const scope = makeGitHubAccountScope(fetchToken);

        const first = yield* scope.resolveCommandScope({
          args: ["pr", "view", "1702", "--repo", "example/studio-website"],
        });
        assert.strictEqual(first.env?.GH_TOKEN, "token-for-example");
        assert.strictEqual(first.attemptedUser, "example");
        assert.deepStrictEqual(first.fallbackUsers, ["savagedigitalsolutions"]);
        assert.strictEqual(fetchToken.mock.calls.length, 1);

        // Cached hit within TTL.
        const second = yield* scope.resolveCommandScope({
          args: ["api", "repos/example/codewrench/pulls/1"],
        });
        assert.strictEqual(second.env?.GH_TOKEN, "token-for-example");
        assert.strictEqual(fetchToken.mock.calls.length, 1);

        // Expires after TTL.
        yield* TestClock.adjust("6 seconds");
        const third = yield* scope.resolveCommandScope({
          args: ["pr", "list", "--repo", "example/codewrench"],
        });
        assert.strictEqual(third.env?.GH_TOKEN, "token-for-example");
        assert.strictEqual(fetchToken.mock.calls.length, 2);
      }).pipe(
        Effect.provideService(GitHubAccountScopeConfig, {
          hosts: MULTI_ACCOUNT_HOSTS,
          processEnv: {},
          tokenCacheTtlMs: 5_000,
        }),
      ),
  );

  it.effect("uses GH_ENTERPRISE_TOKEN for non-github.com hosts", () =>
    Effect.gen(function* () {
      const fetchToken = vi.fn(({ host, user }: { host: string; user: string }) =>
        Effect.succeed(`ent-token-${host}-${user}`),
      );
      const scope = makeGitHubAccountScope(fetchToken);
      const resolved = yield* scope.resolveCommandScope({
        args: ["pr", "list", "--repo", "github.enterprise.test/corp-owner/service"],
      });
      assert.strictEqual(resolved.env?.GH_TOKEN, undefined);
      assert.strictEqual(
        resolved.env?.GH_ENTERPRISE_TOKEN,
        "ent-token-github.enterprise.test-corp-owner",
      );
    }).pipe(
      Effect.provideService(GitHubAccountScopeConfig, {
        hosts: MULTI_ACCOUNT_HOSTS,
        processEnv: {},
      }),
    ),
  );

  it.effect("falls back cleanly when gh auth token --user is unavailable", () =>
    Effect.gen(function* () {
      const fetchToken = vi.fn(() => Effect.succeed(null));
      const scope = makeGitHubAccountScope(fetchToken);
      const resolved = yield* scope.resolveCommandScope({
        args: ["pr", "view", "1702", "--repo", "example/studio-website"],
        env: { CUSTOM_FLAG: "1" },
      });
      assert.deepStrictEqual(resolved.env, { CUSTOM_FLAG: "1" });
      assert.strictEqual(resolved.fallbackUsers.length, 0);
      assert.strictEqual(fetchToken.mock.calls.length, 1);
    }).pipe(
      Effect.provideService(GitHubAccountScopeConfig, {
        hosts: MULTI_ACCOUNT_HOSTS,
        processEnv: {},
      }),
    ),
  );

  it.effect(
    "preserves explicit GH_TOKEN / GITHUB_TOKEN precedence without calling gh auth token",
    () =>
      Effect.gen(function* () {
        const fetchToken = vi.fn(() => Effect.succeed("should-not-be-used"));
        const scope = makeGitHubAccountScope(fetchToken);

        const fromInputEnv = yield* scope.resolveCommandScope({
          args: ["pr", "view", "1702", "--repo", "example/studio-website"],
          env: { GH_TOKEN: "explicit-input-token" },
        });
        assert.strictEqual(fromInputEnv.env?.GH_TOKEN, "explicit-input-token");
        assert.strictEqual(fromInputEnv.fallbackUsers.length, 0);

        const fromProcessEnv = yield* scope
          .resolveCommandScope({
            args: ["pr", "view", "1702", "--repo", "example/studio-website"],
          })
          .pipe(
            Effect.provideService(GitHubAccountScopeConfig, {
              hosts: MULTI_ACCOUNT_HOSTS,
              processEnv: { GITHUB_TOKEN: "explicit-process-token" },
            }),
          );
        assert.strictEqual(fromProcessEnv.env, undefined);
        assert.strictEqual(fromProcessEnv.fallbackUsers.length, 0);
        assert.strictEqual(fetchToken.mock.calls.length, 0);
      }).pipe(
        Effect.provideService(GitHubAccountScopeConfig, {
          hosts: MULTI_ACCOUNT_HOSTS,
          processEnv: {},
        }),
      ),
  );

  it.effect(
    "preserves existing behavior when only one account is configured or command is gh auth",
    () =>
      Effect.gen(function* () {
        const fetchToken = vi.fn(() => Effect.succeed("should-not-be-used"));
        const scope = makeGitHubAccountScope(fetchToken);

        const singleAccount = yield* scope
          .resolveCommandScope({
            args: ["pr", "view", "1702", "--repo", "example/studio-website"],
          })
          .pipe(
            Effect.provideService(GitHubAccountScopeConfig, {
              hosts: new Map([["github.com", { activeUser: "example", users: ["example"] }]]),
              processEnv: {},
            }),
          );
        assert.strictEqual(singleAccount.env, undefined);
        assert.strictEqual(singleAccount.fallbackUsers.length, 0);

        const authCommand = yield* scope.resolveCommandScope({
          args: ["auth", "token", "--user", "example", "--hostname", "github.com"],
        });
        assert.strictEqual(authCommand.env, undefined);
        assert.strictEqual(authCommand.fallbackUsers.length, 0);
        assert.strictEqual(fetchToken.mock.calls.length, 0);
      }).pipe(
        Effect.provideService(GitHubAccountScopeConfig, {
          hosts: MULTI_ACCOUNT_HOSTS,
          processEnv: {},
        }),
      ),
  );

  it.effect("reads hosts.yml read-only without mutating disk contents", () =>
    Effect.gen(function* () {
      const tmpConfig = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "gh-scope-cfg-"));
      try {
        const hostsPath = NodePath.join(tmpConfig, "hosts.yml");
        const initialYaml = `github.com:\n  users:\n    example:\n      oauth_token: gho_fake_a\n    savagedigitalsolutions:\n      oauth_token: gho_fake_b\n  user: savagedigitalsolutions\n`;
        NodeFS.writeFileSync(hostsPath, initialYaml, "utf8");
        const beforeStat = NodeFS.statSync(hostsPath);

        const fetchToken = vi.fn(({ user }: { host: string; user: string }) =>
          Effect.succeed(`resolved-${user}`),
        );
        const scope = makeGitHubAccountScope(fetchToken);
        const resolved = yield* scope
          .resolveCommandScope({
            args: ["pr", "view", "1702", "--repo", "example/studio-website"],
          })
          .pipe(
            Effect.provideService(GitHubAccountScopeConfig, {
              processEnv: { GH_CONFIG_DIR: tmpConfig },
            }),
          );

        assert.strictEqual(resolved.env?.GH_TOKEN, "resolved-example");
        assert.strictEqual(NodeFS.readFileSync(hostsPath, "utf8"), initialYaml);
        assert.strictEqual(NodeFS.statSync(hostsPath).mtimeMs, beforeStat.mtimeMs);
      } finally {
        NodeFS.rmSync(tmpConfig, { recursive: true, force: true });
      }
    }),
  );

  it("identifies repository resolution errors without matching pull request not-found errors", () => {
    assert.strictEqual(
      isGitHubRepositoryResolutionError(
        "GraphQL: Could not resolve to a Repository with the name 'example/studio-website'. (repository)",
      ),
      true,
    );
    assert.strictEqual(
      isGitHubRepositoryResolutionError(
        "GraphQL: Could not resolve to a PullRequest with the number of 4888. (repository.pullRequest)",
      ),
      false,
    );
  });
});
