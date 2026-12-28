// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { parse as parseYamlDocument } from "yaml";

const DEFAULT_GITHUB_HOST = "github.com";
const DEFAULT_TOKEN_CACHE_TTL_MS = 120_000;
const TOKEN_CACHE_MAX_ENTRIES = 64;
const MAX_GIT_CONFIG_WALK_DEPTH = 32;

const NON_REPOSITORY_PATH_OWNERS = new Set([
  "apps",
  "collections",
  "enterprise",
  "explore",
  "features",
  "gist",
  "issues",
  "login",
  "marketplace",
  "new",
  "notifications",
  "organizations",
  "orgs",
  "pricing",
  "pulls",
  "search",
  "security",
  "sessions",
  "settings",
  "sponsors",
  "topics",
  "trending",
  "user-attachments",
  "users",
]);

const REPOSITORY_RESOLUTION_ERROR_RE = /could not resolve to a repository/i;
const GRAPHQL_REPOSITORY_OWNER_RE = /\brepository\s*\(\s*owner\s*:\s*"([^"]+)"/g;
const OWNER_SEGMENT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const GraphQlStdinSchema = Schema.Struct({
  query: Schema.optional(Schema.String),
  variables: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});

export interface GitHubHostAccounts {
  readonly activeUser: string | null;
  readonly users: ReadonlyArray<string>;
}

export interface GitHubRepositoryTarget {
  readonly host: string;
  readonly owner: string | null;
}

export interface GitHubAccountScopeOptions {
  /** Overrides reading `hosts.yml` from disk (primarily for deterministic unit tests). */
  readonly hosts?: ReadonlyMap<string, GitHubHostAccounts> | null;
  /** Overrides `process.env` inspection (primarily for deterministic unit tests). */
  readonly processEnv?: NodeJS.ProcessEnv;
  /** Overrides in-memory token cache TTL in milliseconds. */
  readonly tokenCacheTtlMs?: number;
}

export const GitHubAccountScopeConfig = Context.Reference<GitHubAccountScopeOptions>(
  "t3/sourceControl/GitHubAccountScopeConfig",
  { defaultValue: () => ({}) },
);

export type GitHubTokenFetcher = (input: {
  readonly host: string;
  readonly user: string;
}) => Effect.Effect<string | null>;

export interface ResolvedGitHubCommandScope {
  readonly host: string;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly attemptedUser: string | null;
  readonly fallbackUsers: ReadonlyArray<string>;
}

interface HostsFileCacheEntry {
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly hosts: ReadonlyMap<string, GitHubHostAccounts>;
}

let hostsFileCache: HostsFileCacheEntry | null = null;

function nonEmptyTrimmed(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidOwner(value: string): boolean {
  return OWNER_SEGMENT_RE.test(value) && !NON_REPOSITORY_PATH_OWNERS.has(value.toLowerCase());
}

/**
 * Parses `gh` CLI's `hosts.yml` metadata without retaining any token or secret values.
 */
export function parseGitHubHostsYaml(raw: string): ReadonlyMap<string, GitHubHostAccounts> {
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(raw);
  } catch {
    return new Map();
  }
  if (!isPlainRecord(parsed)) {
    return new Map();
  }

  const result = new Map<string, GitHubHostAccounts>();
  for (const [rawHost, rawConfig] of Object.entries(parsed)) {
    const host = nonEmptyTrimmed(rawHost)?.toLowerCase();
    if (!host || !isPlainRecord(rawConfig)) continue;

    const activeUser = nonEmptyTrimmed(rawConfig.user);
    const seen = new Set<string>();
    const users: string[] = [];
    const addUser = (login: string | null) => {
      if (!login) return;
      const lower = login.toLowerCase();
      if (seen.has(lower)) return;
      seen.add(lower);
      users.push(login);
    };

    if (isPlainRecord(rawConfig.users)) {
      for (const login of Object.keys(rawConfig.users)) {
        addUser(nonEmptyTrimmed(login));
      }
    }
    addUser(activeUser);

    if (users.length > 0) {
      result.set(host, { activeUser, users });
    }
  }
  return result;
}

function resolveGitHubHostsPath(
  processEnv: NodeJS.ProcessEnv = globalThis.process.env,
  homedir: string = NodeOS.homedir(),
): string {
  const ghConfigDir = nonEmptyTrimmed(processEnv.GH_CONFIG_DIR);
  if (ghConfigDir) {
    return NodePath.join(ghConfigDir, "hosts.yml");
  }
  const xdgConfigHome = nonEmptyTrimmed(processEnv.XDG_CONFIG_HOME);
  if (xdgConfigHome) {
    return NodePath.join(xdgConfigHome, "gh", "hosts.yml");
  }
  return NodePath.join(homedir, ".config", "gh", "hosts.yml");
}

function readGitHubHostsAccounts(
  processEnv: NodeJS.ProcessEnv = globalThis.process.env,
): ReadonlyMap<string, GitHubHostAccounts> {
  const hostsPath = resolveGitHubHostsPath(processEnv);
  try {
    const stat = NodeFS.statSync(hostsPath);
    if (
      hostsFileCache !== null &&
      hostsFileCache.path === hostsPath &&
      hostsFileCache.mtimeMs === stat.mtimeMs &&
      hostsFileCache.size === stat.size
    ) {
      return hostsFileCache.hosts;
    }
    const content = NodeFS.readFileSync(hostsPath, "utf8");
    const hosts = parseGitHubHostsYaml(content);
    hostsFileCache = {
      path: hostsPath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      hosts,
    };
    return hosts;
  } catch {
    return new Map();
  }
}

function effectiveEnvValue(
  key: string,
  inputEnv: NodeJS.ProcessEnv | undefined,
  processEnv: NodeJS.ProcessEnv,
): string | undefined {
  if (inputEnv !== undefined && Object.prototype.hasOwnProperty.call(inputEnv, key)) {
    return inputEnv[key];
  }
  return processEnv[key];
}

function hasExplicitGitHubToken(
  host: string,
  inputEnv: NodeJS.ProcessEnv | undefined,
  processEnv: NodeJS.ProcessEnv = globalThis.process.env,
): boolean {
  const keys =
    host.toLowerCase() === DEFAULT_GITHUB_HOST
      ? (["GH_TOKEN", "GITHUB_TOKEN"] as const)
      : (["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const);
  return keys.some((key) => nonEmptyTrimmed(effectiveEnvValue(key, inputEnv, processEnv)) !== null);
}

export function mergeGitHubTokenEnv(
  host: string,
  inputEnv: NodeJS.ProcessEnv | undefined,
  token: string,
): NodeJS.ProcessEnv {
  if (host.toLowerCase() === DEFAULT_GITHUB_HOST) {
    return {
      ...inputEnv,
      GH_TOKEN: token,
    };
  }
  return {
    ...inputEnv,
    GH_ENTERPRISE_TOKEN: token,
  };
}

export function isGitHubRepositoryResolutionError(
  stderr: string | undefined,
  stdout?: string | undefined,
): boolean {
  return (
    (stderr !== undefined && REPOSITORY_RESOLUTION_ERROR_RE.test(stderr)) ||
    (stdout !== undefined && REPOSITORY_RESOLUTION_ERROR_RE.test(stdout))
  );
}

export function parseGitHubRepositoryTarget(
  spec: string,
  defaultHost: string = DEFAULT_GITHUB_HOST,
): { readonly host: string; readonly owner: string } | null {
  const trimmed = spec.trim();
  if (trimmed.length === 0) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const host = url.hostname.toLowerCase();
      if (!host) return null;
      const segments = url.pathname.split("/").filter(Boolean);
      const [first, second, third] = segments;
      // Handle https://api.github.com/repos/<owner>/<repo>/...
      if (host === "api.github.com" && first?.toLowerCase() === "repos") {
        if (second && third && isValidOwner(second) && REPO_SEGMENT_RE.test(third)) {
          return { host: DEFAULT_GITHUB_HOST, owner: second };
        }
        return null;
      }
      if (
        first &&
        second &&
        isValidOwner(first) &&
        REPO_SEGMENT_RE.test(second.replace(/\.git$/i, ""))
      ) {
        return { host, owner: first };
      }
      return null;
    } catch {
      return null;
    }
  }

  if (trimmed.includes("@") || trimmed.includes(":")) {
    const [remoteHost, owner, repo, ...rest] = normalizeGitRemoteUrl(trimmed).split("/");
    if (
      remoteHost &&
      remoteHost.includes(".") &&
      owner &&
      repo &&
      rest.length === 0 &&
      isValidOwner(owner) &&
      REPO_SEGMENT_RE.test(repo)
    ) {
      return { host: remoteHost.toLowerCase(), owner };
    }
  }

  const clean = trimmed.replace(/^\/+|\/+$/g, "");
  const parts = clean.split("/");
  if (parts.length === 2) {
    const [owner, repo] = parts;
    if (owner && repo && isValidOwner(owner) && REPO_SEGMENT_RE.test(repo.replace(/\.git$/i, ""))) {
      return { host: defaultHost.toLowerCase(), owner };
    }
  }
  if (parts.length === 3) {
    const [host, owner, repo] = parts;
    if (
      host &&
      host.includes(".") &&
      owner &&
      repo &&
      isValidOwner(owner) &&
      REPO_SEGMENT_RE.test(repo.replace(/\.git$/i, ""))
    ) {
      return { host: host.toLowerCase(), owner };
    }
  }
  return null;
}

export function extractGitHubPullRequestOwner(url: string): string | null {
  return parseGitHubRepositoryTarget(url)?.owner ?? null;
}

function extractSingleGraphQlQueryOwner(query: string): string | null {
  let matchedOwner: string | null = null;
  for (const match of query.matchAll(GRAPHQL_REPOSITORY_OWNER_RE)) {
    const owner = nonEmptyTrimmed(match[1]);
    if (!owner || !isValidOwner(owner)) return null;
    if (matchedOwner === null) {
      matchedOwner = owner;
    } else if (matchedOwner.toLowerCase() !== owner.toLowerCase()) {
      // Mixed owners in one GraphQL query cannot be safely scoped to a single account.
      return null;
    }
  }
  return matchedOwner;
}

function extractOwnerFromApiEndpoint(
  endpoint: string,
  defaultHost: string,
): { readonly host: string; readonly owner: string } | null {
  const trimmed = endpoint.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return parseGitHubRepositoryTarget(trimmed, defaultHost);
  }
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? "";
  const match = /^\/?repos\/([^/]+)\/([^/]+)(?:\/|$)/i.exec(withoutQuery);
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  if (!owner || !repo || !isValidOwner(owner) || !REPO_SEGMENT_RE.test(repo)) {
    return null;
  }
  return { host: defaultHost.toLowerCase(), owner };
}

function extractOwnerFromFieldAssignment(rawField: string): {
  readonly owner: string | null;
  readonly queryOwner: string | null;
} {
  const eq = rawField.indexOf("=");
  if (eq <= 0) return { owner: null, queryOwner: null };
  const key = rawField.slice(0, eq).trim();
  const value = rawField.slice(eq + 1);
  if (key === "owner") {
    const candidate = nonEmptyTrimmed(value);
    return {
      owner: candidate && isValidOwner(candidate) ? candidate : null,
      queryOwner: null,
    };
  }
  if (key === "query") {
    return {
      owner: null,
      queryOwner: extractSingleGraphQlQueryOwner(value),
    };
  }
  return { owner: null, queryOwner: null };
}

export function extractGitHubTargetFromArgs(
  args: ReadonlyArray<string>,
  stdin?: string,
): GitHubRepositoryTarget {
  let explicitHost: string | null = null;
  let repoTarget: { readonly host: string; readonly owner: string } | null = null;
  let urlTarget: { readonly host: string; readonly owner: string } | null = null;
  let apiEndpointTarget: { readonly host: string; readonly owner: string } | null = null;
  let graphqlOwner: string | null = null;
  let graphqlQueryOwner: string | null = null;

  const isApi = args[0] === "api";
  const isRepoCommand = args[0] === "repo" && args.length >= 3;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;

    if (arg === "--hostname") {
      const next = nonEmptyTrimmed(args[i + 1]);
      if (next) {
        explicitHost = next.toLowerCase();
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--hostname=")) {
      const next = nonEmptyTrimmed(arg.slice("--hostname=".length));
      if (next) explicitHost = next.toLowerCase();
      continue;
    }

    if (arg === "--repo" || arg === "-R") {
      const next = args[i + 1];
      if (next !== undefined) {
        repoTarget ??= parseGitHubRepositoryTarget(next, explicitHost ?? DEFAULT_GITHUB_HOST);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--repo=")) {
      repoTarget ??= parseGitHubRepositoryTarget(
        arg.slice("--repo=".length),
        explicitHost ?? DEFAULT_GITHUB_HOST,
      );
      continue;
    }
    if (arg.startsWith("-R=")) {
      repoTarget ??= parseGitHubRepositoryTarget(
        arg.slice("-R=".length),
        explicitHost ?? DEFAULT_GITHUB_HOST,
      );
      continue;
    }
    if (arg.startsWith("-R") && arg.length > 2) {
      repoTarget ??= parseGitHubRepositoryTarget(arg.slice(2), explicitHost ?? DEFAULT_GITHUB_HOST);
      continue;
    }

    if (isApi) {
      if (arg === "-f" || arg === "-F" || arg === "--raw-field" || arg === "--field") {
        const next = args[i + 1];
        if (next !== undefined) {
          const parsedField = extractOwnerFromFieldAssignment(next);
          graphqlOwner ??= parsedField.owner;
          graphqlQueryOwner ??= parsedField.queryOwner;
          i += 1;
        }
        continue;
      }
      if (
        arg.startsWith("-f=") ||
        arg.startsWith("-F=") ||
        arg.startsWith("--raw-field=") ||
        arg.startsWith("--field=")
      ) {
        const eq = arg.indexOf("=");
        const parsedField = extractOwnerFromFieldAssignment(arg.slice(eq + 1));
        graphqlOwner ??= parsedField.owner;
        graphqlQueryOwner ??= parsedField.queryOwner;
        continue;
      }
      if (!arg.startsWith("-") && i > 0) {
        apiEndpointTarget ??= extractOwnerFromApiEndpoint(arg, explicitHost ?? DEFAULT_GITHUB_HOST);
      }
    }

    if (/^https?:\/\//i.test(arg)) {
      urlTarget ??= parseGitHubRepositoryTarget(arg, explicitHost ?? DEFAULT_GITHUB_HOST);
    }
  }

  if (repoTarget !== null) {
    return {
      host: explicitHost ?? repoTarget.host,
      owner: repoTarget.owner,
    };
  }

  if (isRepoCommand && !args[2]!.startsWith("-")) {
    const parsedRepoArg = parseGitHubRepositoryTarget(
      args[2]!,
      explicitHost ?? DEFAULT_GITHUB_HOST,
    );
    if (parsedRepoArg !== null) {
      return {
        host: explicitHost ?? parsedRepoArg.host,
        owner: parsedRepoArg.owner,
      };
    }
  }

  if (apiEndpointTarget !== null) {
    return {
      host: explicitHost ?? apiEndpointTarget.host,
      owner: apiEndpointTarget.owner,
    };
  }

  if (urlTarget !== null) {
    return {
      host: explicitHost ?? urlTarget.host,
      owner: urlTarget.owner,
    };
  }

  const host = explicitHost ?? DEFAULT_GITHUB_HOST;
  if (graphqlOwner !== null) {
    return { host, owner: graphqlOwner };
  }
  if (graphqlQueryOwner !== null) {
    return { host, owner: graphqlQueryOwner };
  }

  if (isApi && stdin !== undefined && stdin.trim().length > 0) {
    const decoded = decodeJsonResult(GraphQlStdinSchema)(stdin);
    if (Result.isSuccess(decoded)) {
      const ownerVar = nonEmptyTrimmed(decoded.success.variables?.owner);
      if (ownerVar && isValidOwner(ownerVar)) {
        return { host, owner: ownerVar };
      }
      if (decoded.success.query !== undefined) {
        const queryOwner = extractSingleGraphQlQueryOwner(decoded.success.query);
        if (queryOwner !== null) {
          return { host, owner: queryOwner };
        }
      }
    }
  }

  return { host, owner: null };
}

function resolveGitConfigPath(cwd: string): string | null {
  let current = NodePath.resolve(cwd);
  for (let depth = 0; depth < MAX_GIT_CONFIG_WALK_DEPTH; depth += 1) {
    const dotGit = NodePath.join(current, ".git");
    try {
      const stat = NodeFS.statSync(dotGit);
      if (stat.isDirectory()) {
        return NodePath.join(dotGit, "config");
      }
      if (stat.isFile()) {
        const pointer = NodeFS.readFileSync(dotGit, "utf8");
        const match = /^gitdir:\s*(.+)$/im.exec(pointer);
        if (!match?.[1]) return null;
        const gitDir = NodePath.resolve(current, match[1].trim());
        const commonDirFile = NodePath.join(gitDir, "commondir");
        if (NodeFS.existsSync(commonDirFile)) {
          const commonRel = NodeFS.readFileSync(commonDirFile, "utf8").trim();
          if (commonRel.length > 0) {
            return NodePath.join(NodePath.resolve(gitDir, commonRel), "config");
          }
        }
        return NodePath.join(gitDir, "config");
      }
    } catch {
      // Continue walking up to parent directory.
    }
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Resolves the repository owner for `cwd` by reading `.git/config` directly (supporting normal
 * checkouts and linked worktrees without spawning a `git` subprocess).
 */
export function resolveGitHubTargetFromCwd(
  cwd: string | undefined,
  preferredHost: string = DEFAULT_GITHUB_HOST,
): { readonly host: string; readonly owner: string } | null {
  if (!cwd || cwd.trim().length === 0) return null;
  const configPath = resolveGitConfigPath(cwd);
  if (!configPath) return null;

  let configText: string;
  try {
    configText = NodeFS.readFileSync(configPath, "utf8");
  } catch {
    return null;
  }

  const targetHost = preferredHost.toLowerCase();
  const repositories = new Map<string, { readonly host: string; readonly owner: string }>();
  const marks: Array<{ readonly remote: string; readonly value: string }> = [];
  let activeRemote: string | null = null;

  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;

    if (line.startsWith("[")) {
      const remoteMatch = /^\[remote\s+"([^"]+)"\]$/i.exec(line);
      activeRemote = remoteMatch?.[1] ?? null;
      continue;
    }

    if (activeRemote === null) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const value = line.slice(eq + 1).trim();

    if (key === "url" && !repositories.has(activeRemote)) {
      const [remoteHost, owner, repo, ...rest] = normalizeGitRemoteUrl(value).split("/");
      if (
        remoteHost &&
        remoteHost.toLowerCase() === targetHost &&
        owner &&
        repo &&
        rest.length === 0 &&
        isValidOwner(owner)
      ) {
        repositories.set(activeRemote, { host: targetHost, owner });
      }
    } else if (key === "gh-resolved" && value.length > 0) {
      marks.push({ remote: activeRemote, value });
    }
  }

  if (marks.length === 1) {
    const mark = marks[0]!;
    if (mark.value === "base") {
      return repositories.get(mark.remote) ?? null;
    }
    const parsedMark = parseGitHubRepositoryTarget(mark.value, targetHost);
    if (parsedMark !== null) {
      return parsedMark;
    }
  }

  if (repositories.size === 0) return null;
  const score = (remoteName: string) =>
    ["origin", "github", "upstream"].indexOf(remoteName.toLowerCase()) + 1;
  const ranked = [...repositories.entries()].toSorted(
    ([left], [right]) => score(right) - score(left),
  );
  const [top, next] = ranked;
  return top !== undefined && (next === undefined || score(top[0]) > score(next[0]))
    ? top[1]
    : null;
}

export interface GitHubAccountScope {
  readonly resolveUserToken: (
    host: string,
    user: string,
  ) => Effect.Effect<Redacted.Redacted<string> | null>;
  readonly resolveCommandScope: (input: {
    readonly args: ReadonlyArray<string>;
    readonly stdin?: string | undefined;
    readonly cwd?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly target?: { readonly host?: string; readonly owner?: string | null } | undefined;
  }) => Effect.Effect<ResolvedGitHubCommandScope>;
}

export function makeGitHubAccountScope(fetchToken: GitHubTokenFetcher): GitHubAccountScope {
  const tokenCache = new Map<
    string,
    { readonly token: Redacted.Redacted<string>; readonly expiresAtMs: number }
  >();

  const cacheKey = (host: string, user: string) => `${host.toLowerCase()}\0${user.toLowerCase()}`;

  const resolveUserToken: GitHubAccountScope["resolveUserToken"] = (host, user) =>
    Effect.gen(function* () {
      const config = yield* GitHubAccountScopeConfig;
      const ttlMs = config.tokenCacheTtlMs ?? DEFAULT_TOKEN_CACHE_TTL_MS;
      const now = yield* Clock.currentTimeMillis;
      const key = cacheKey(host, user);
      const cached = tokenCache.get(key);
      if (cached !== undefined && cached.expiresAtMs > now) {
        return cached.token;
      }

      const rawToken = yield* fetchToken({ host, user }).pipe(
        Effect.catchCause(() => Effect.succeed(null)),
      );
      const trimmed = nonEmptyTrimmed(rawToken);
      if (trimmed === null) {
        tokenCache.delete(key);
        return null;
      }

      const redacted = Redacted.make(trimmed);
      if (ttlMs > 0) {
        if (tokenCache.size >= TOKEN_CACHE_MAX_ENTRIES && !tokenCache.has(key)) {
          const oldest = tokenCache.keys().next().value;
          if (oldest !== undefined) tokenCache.delete(oldest);
        }
        tokenCache.set(key, { token: redacted, expiresAtMs: now + ttlMs });
      }
      return redacted;
    });

  const resolveCommandScope: GitHubAccountScope["resolveCommandScope"] = (input) =>
    Effect.gen(function* () {
      const parsedFromArgs = extractGitHubTargetFromArgs(input.args, input.stdin);
      const host = (input.target?.host ?? parsedFromArgs.host).toLowerCase();

      // Never inject tokens into `gh auth ...` subcommands (prevents recursion and preserves auth queries).
      if (input.args[0] === "auth") {
        return {
          host,
          env: input.env,
          attemptedUser: null,
          fallbackUsers: [],
        };
      }

      const config = yield* GitHubAccountScopeConfig;
      const processEnv = config.processEnv ?? globalThis.process.env;
      if (hasExplicitGitHubToken(host, input.env, processEnv)) {
        return {
          host,
          env: input.env,
          attemptedUser: null,
          fallbackUsers: [],
        };
      }

      const hosts =
        config.hosts !== undefined
          ? (config.hosts ?? new Map<string, GitHubHostAccounts>())
          : readGitHubHostsAccounts(processEnv);
      const hostAccounts = hosts.get(host);
      // Preserve existing behavior when zero or one account is configured for the host.
      if (!hostAccounts || hostAccounts.users.length <= 1) {
        return {
          host,
          env: input.env,
          attemptedUser: null,
          fallbackUsers: [],
        };
      }

      const explicitOwner = nonEmptyTrimmed(input.target?.owner);
      const allowCwdOwner =
        input.args[0] !== "api" ||
        input.args.some((arg) => arg.includes(":owner") || arg.includes("{owner}"));
      const owner =
        explicitOwner ??
        parsedFromArgs.owner ??
        (allowCwdOwner ? (resolveGitHubTargetFromCwd(input.cwd, host)?.owner ?? null) : null);

      const matchedUser =
        owner === null
          ? null
          : (hostAccounts.users.find((u) => u.toLowerCase() === owner.toLowerCase()) ?? null);

      if (matchedUser !== null) {
        const token = yield* resolveUserToken(host, matchedUser);
        if (token !== null) {
          const fallbackUsers = hostAccounts.users.filter(
            (u) => u.toLowerCase() !== matchedUser.toLowerCase(),
          );
          return {
            host,
            env: mergeGitHubTokenEnv(host, input.env, Redacted.value(token)),
            attemptedUser: matchedUser,
            fallbackUsers,
          };
        }
        // Safe fallback when `gh auth token --user <owner>` is unavailable.
        return {
          host,
          env: input.env,
          attemptedUser: hostAccounts.activeUser,
          fallbackUsers: [],
        };
      }

      const activeLower = hostAccounts.activeUser?.toLowerCase() ?? null;
      const fallbackUsers = hostAccounts.users.filter((u) => u.toLowerCase() !== activeLower);
      return {
        host,
        env: input.env,
        attemptedUser: hostAccounts.activeUser,
        fallbackUsers,
      };
    });

  return {
    resolveUserToken,
    resolveCommandScope,
  };
}
