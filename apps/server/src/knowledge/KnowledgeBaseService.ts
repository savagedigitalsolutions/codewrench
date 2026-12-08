import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { SettlementKnowledgeBaseConfig } from "../orchestration-v2/SettlementKnowledgeBase.ts";

const MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_READ_MAX_CHARS = 16_000;
const MAX_READ_CHARS = 64_000;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;
const SNIPPET_MAX_CHARS = 240;

const ALLOWED_EXTENSIONS = new Set([".md", ".txt"]);
const SKIPPED_NAMES = new Set([".git", "node_modules"]);

export class KnowledgeBaseError extends Schema.TaggedError<KnowledgeBaseError>()(
  "KnowledgeBaseError",
  {
    code: Schema.Literals(["invalid_path", "not_found", "io_error"]),
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export interface KnowledgeBaseSearchInput {
  readonly query: string;
  readonly prefix?: string | undefined;
  readonly limit?: number | undefined;
}

export interface KnowledgeBaseSearchHit {
  readonly path: string;
  readonly title: string;
  readonly snippet: string;
  readonly score: number;
  readonly updatedAt: string;
}

export interface KnowledgeBaseReadInput {
  readonly path: string;
  readonly maxChars?: number | undefined;
}

export interface KnowledgeBaseReadResult {
  readonly path: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly sizeBytes: number;
}

export interface KnowledgeBaseListInput {
  readonly prefix?: string | undefined;
  readonly limit?: number | undefined;
}

export interface KnowledgeBaseEntry {
  readonly path: string;
  readonly sizeBytes: number;
  readonly updatedAt: string;
}

export interface KnowledgeBaseServiceShape {
  readonly search: (
    input: KnowledgeBaseSearchInput,
  ) => Effect.Effect<ReadonlyArray<KnowledgeBaseSearchHit>, KnowledgeBaseError>;
  readonly read: (
    input: KnowledgeBaseReadInput,
  ) => Effect.Effect<KnowledgeBaseReadResult, KnowledgeBaseError>;
  readonly list: (
    input?: KnowledgeBaseListInput,
  ) => Effect.Effect<ReadonlyArray<KnowledgeBaseEntry>, KnowledgeBaseError>;
}

export class KnowledgeBaseService extends Context.Service<
  KnowledgeBaseService,
  KnowledgeBaseServiceShape
>()("t3/knowledge/KnowledgeBaseService") {}

interface IndexedFile {
  readonly relPath: string;
  readonly realPath: string;
  readonly sizeBytes: number;
  readonly updatedAt: string;
}

const isInsideRoot = (path: Path.Path, rootReal: string, targetReal: string): boolean => {
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

const toPosixPath = (path: Path.Path, filePath: string): string =>
  filePath.split(path.sep).join("/");

const isSkippedName = (name: string): boolean => SKIPPED_NAMES.has(name) || name.startsWith(".");

const posixExtname = (filePath: string): string => {
  const slash = filePath.lastIndexOf("/");
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
};

const posixBasename = (filePath: string): string => {
  const slash = filePath.lastIndexOf("/");
  return slash >= 0 ? filePath.slice(slash + 1) : filePath;
};

const hasAllowedExtension = (filePath: string): boolean =>
  ALLOWED_EXTENSIONS.has(posixExtname(filePath).toLowerCase());

const clampInt = (
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(Math.floor(value), max));
};

const normalizeRelativePath = (
  raw: string,
  options: { readonly allowEmpty: boolean },
): Effect.Effect<string, KnowledgeBaseError> =>
  Effect.suspend(() => {
    if (raw.includes("\0")) {
      return Effect.fail(
        new KnowledgeBaseError({
          code: "invalid_path",
          message: "Knowledge base path must not contain null bytes.",
        }),
      );
    }
    const slashNormalized = raw.trim().replaceAll("\\", "/");
    if (slashNormalized.startsWith("/") || /^[a-zA-Z]:/.test(slashNormalized)) {
      return Effect.fail(
        new KnowledgeBaseError({
          code: "invalid_path",
          message: "Knowledge base path must be relative to the knowledge base root.",
        }),
      );
    }
    const trimmed = slashNormalized.replace(/^\/+|\/+$/g, "");
    if (trimmed === "") {
      if (options.allowEmpty) return Effect.succeed("");
      return Effect.fail(
        new KnowledgeBaseError({
          code: "invalid_path",
          message: "Knowledge base path must not be empty.",
        }),
      );
    }
    const segments = trimmed.split("/");
    for (const segment of segments) {
      if (segment === "" || segment === "." || segment === ".." || isSkippedName(segment)) {
        return Effect.fail(
          new KnowledgeBaseError({
            code: "invalid_path",
            message: `Invalid knowledge base path segment "${segment}".`,
          }),
        );
      }
    }
    return Effect.succeed(segments.join("/"));
  });

const matchesPrefix = (relPath: string, prefix: string): boolean => {
  if (prefix === "") return true;
  return relPath === prefix || relPath.startsWith(`${prefix}/`) || relPath.startsWith(prefix);
};

const shouldDescendDir = (dirRel: string, prefix: string): boolean => {
  if (prefix === "") return true;
  return (
    dirRel === prefix ||
    prefix.startsWith(`${dirRel}/`) ||
    dirRel.startsWith(`${prefix}/`) ||
    dirRel.startsWith(prefix)
  );
};

const extractTitle = (relPath: string, content: string): string => {
  const headingMatch = /^\s*#\s+(.+?)\s*#*$/m.exec(content);
  if (headingMatch?.[1]) {
    return headingMatch[1].trim();
  }
  const base = posixBasename(relPath);
  const ext = posixExtname(base);
  return ext ? base.slice(0, -ext.length) : base;
};

const extractHeadings = (content: string): string => {
  const headings: string[] = [];
  const regex = /^\s*#{1,6}\s+(.+?)\s*#*$/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    if (match[1]) headings.push(match[1].trim());
  }
  return headings.join("\n");
};

const countOccurrences = (haystack: string, needle: string, cap: number): number => {
  if (needle === "") return 0;
  let count = 0;
  let index = 0;
  while (count < cap) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) break;
    count += 1;
    index = found + needle.length;
  }
  return count;
};

const buildSnippet = (content: string, phrase: string, terms: ReadonlyArray<string>): string => {
  const normalizedContent = content.replace(/\r\n/g, "\n");
  const lower = normalizedContent.toLowerCase();
  let matchIndex = phrase.length > 0 ? lower.indexOf(phrase) : -1;
  if (matchIndex === -1) {
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) {
        matchIndex = idx;
      }
    }
  }
  if (matchIndex === -1) {
    const trimmed = normalizedContent.replace(/\s+/g, " ").trim();
    return trimmed.length <= SNIPPET_MAX_CHARS
      ? trimmed
      : `${trimmed.slice(0, SNIPPET_MAX_CHARS - 3).trimEnd()}...`;
  }
  const lead = 60;
  const start = Math.max(0, matchIndex - lead);
  const end = Math.min(normalizedContent.length, start + SNIPPET_MAX_CHARS);
  let slice = normalizedContent.slice(start, end).replace(/\s+/g, " ").trim();
  if (start > 0) slice = `...${slice}`;
  if (end < normalizedContent.length) slice = `${slice}...`;
  return slice;
};

const scoreDocument = (input: {
  readonly relPath: string;
  readonly content: string;
  readonly phrase: string;
  readonly terms: ReadonlyArray<string>;
}): number => {
  const pathLower = input.relPath.toLowerCase();
  const headingsLower = extractHeadings(input.content).toLowerCase();
  const bodyLower = input.content.toLowerCase();

  let score = 0;
  if (input.phrase.length > 0) {
    if (pathLower.includes(input.phrase)) score += 30;
    if (headingsLower.includes(input.phrase)) score += 25;
    if (bodyLower.includes(input.phrase)) score += 10;
  }

  let matchedTerms = 0;
  for (const term of input.terms) {
    const inPath = pathLower.includes(term);
    const inHeading = headingsLower.includes(term);
    const bodyCount = countOccurrences(bodyLower, term, 5);
    if (inPath) score += 15;
    if (inHeading) score += 12;
    if (bodyCount > 0) score += 3 + bodyCount;
    if (inPath || inHeading || bodyCount > 0) matchedTerms += 1;
  }

  if (score === 0) return 0;
  if (input.terms.length > 1 && matchedTerms === input.terms.length) {
    score += 10;
  }
  return score;
};

const makeKnowledgeBaseService = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* SettlementKnowledgeBaseConfig;

  const resolveRootReal = (): Effect.Effect<string | null> =>
    Effect.gen(function* () {
      const directory = config.directory.trim();
      if (directory === "") return null;
      const real = yield* fs.realPath(directory).pipe(Effect.option);
      if (Option.isNone(real)) return null;
      const info = yield* fs.stat(real.value).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "Directory") return null;
      return real.value;
    });

  const collectFiles = (
    rootReal: string,
    prefix: string,
  ): Effect.Effect<ReadonlyArray<IndexedFile>> =>
    Effect.gen(function* () {
      const files: IndexedFile[] = [];
      const visitedDirs = new Set<string>([rootReal]);

      const walk = (dirFull: string, dirRel: string): Effect.Effect<void> =>
        Effect.gen(function* () {
          const entries = yield* fs.readDirectory(dirFull).pipe(Effect.orElseSucceed(() => []));
          const sortedEntries = [...entries].toSorted((a, b) => a.localeCompare(b));
          for (const name of sortedEntries) {
            if (isSkippedName(name)) continue;
            const entryFull = path.join(dirFull, name);
            const entryRel = dirRel === "" ? name : `${dirRel}/${name}`;
            const entryRealOption = yield* fs.realPath(entryFull).pipe(Effect.option);
            if (Option.isNone(entryRealOption)) continue;
            const entryReal = entryRealOption.value;
            if (!isInsideRoot(path, rootReal, entryReal)) continue;

            const statOption = yield* fs.stat(entryReal).pipe(Effect.option);
            if (Option.isNone(statOption)) continue;
            const stat = statOption.value;

            if (stat.type === "Directory") {
              if (!shouldDescendDir(entryRel, prefix)) continue;
              if (visitedDirs.has(entryReal)) continue;
              visitedDirs.add(entryReal);
              yield* walk(entryFull, entryRel);
              continue;
            }

            if (stat.type !== "File") continue;
            if (!hasAllowedExtension(name)) continue;
            if (!matchesPrefix(entryRel, prefix)) continue;
            const sizeBytes = Number(stat.size);
            if (!Number.isFinite(sizeBytes) || sizeBytes > MAX_FILE_BYTES) continue;

            const updatedAt = Option.match(stat.mtime, {
              onNone: () => "1970-01-01T00:00:00.000Z",
              onSome: (date) => date.toISOString(),
            });
            files.push({
              relPath: entryRel,
              realPath: entryReal,
              sizeBytes,
              updatedAt,
            });
          }
        });

      yield* walk(rootReal, "");
      return files;
    });

  const list: KnowledgeBaseServiceShape["list"] = (input) =>
    Effect.gen(function* () {
      const prefix = yield* normalizeRelativePath(input?.prefix ?? "", { allowEmpty: true });
      const limit = clampInt(input?.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
      const rootReal = yield* resolveRootReal();
      if (rootReal === null) return [];
      const files = yield* collectFiles(rootReal, prefix);
      return files
        .toSorted((a, b) => a.relPath.localeCompare(b.relPath))
        .slice(0, limit)
        .map((file) => ({
          path: file.relPath,
          sizeBytes: file.sizeBytes,
          updatedAt: file.updatedAt,
        }));
    });

  const search: KnowledgeBaseServiceShape["search"] = (input) =>
    Effect.gen(function* () {
      const prefix = yield* normalizeRelativePath(input.prefix ?? "", { allowEmpty: true });
      const limit = clampInt(input.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
      const trimmedQuery = input.query.trim().toLowerCase();
      if (trimmedQuery === "") return [];
      const terms = [...new Set(trimmedQuery.split(/\s+/).filter((term) => term.length > 0))];
      if (terms.length === 0) return [];

      const rootReal = yield* resolveRootReal();
      if (rootReal === null) return [];
      const files = yield* collectFiles(rootReal, prefix);
      const hits: KnowledgeBaseSearchHit[] = [];

      for (const file of files) {
        const contentOption = yield* fs.readFileString(file.realPath).pipe(Effect.option);
        if (Option.isNone(contentOption)) continue;
        const content = contentOption.value;
        const score = scoreDocument({
          relPath: file.relPath,
          content,
          phrase: trimmedQuery,
          terms,
        });
        if (score <= 0) continue;
        hits.push({
          path: file.relPath,
          title: extractTitle(file.relPath, content),
          snippet: buildSnippet(content, trimmedQuery, terms),
          score,
          updatedAt: file.updatedAt,
        });
      }

      return hits
        .toSorted(
          (a, b) =>
            b.score - a.score ||
            b.updatedAt.localeCompare(a.updatedAt) ||
            a.path.localeCompare(b.path),
        )
        .slice(0, limit);
    });

  const read: KnowledgeBaseServiceShape["read"] = (input) =>
    Effect.gen(function* () {
      const relPath = yield* normalizeRelativePath(input.path, { allowEmpty: false });
      if (!hasAllowedExtension(relPath)) {
        return yield* new KnowledgeBaseError({
          code: "invalid_path",
          message: "Only .md and .txt files can be read from the knowledge base.",
        });
      }
      const rootReal = yield* resolveRootReal();
      if (rootReal === null) {
        return yield* new KnowledgeBaseError({
          code: "not_found",
          message: "Knowledge base directory does not exist.",
        });
      }
      const candidate = path.resolve(rootReal, relPath);
      if (!isInsideRoot(path, rootReal, candidate)) {
        return yield* new KnowledgeBaseError({
          code: "invalid_path",
          message: "Knowledge base path escapes the knowledge base root.",
        });
      }
      const targetRealOption = yield* fs.realPath(candidate).pipe(Effect.option);
      if (Option.isNone(targetRealOption)) {
        return yield* new KnowledgeBaseError({
          code: "not_found",
          message: `Knowledge base file "${relPath}" was not found.`,
        });
      }
      const targetReal = targetRealOption.value;
      if (!isInsideRoot(path, rootReal, targetReal)) {
        return yield* new KnowledgeBaseError({
          code: "invalid_path",
          message: "Knowledge base symlink escapes the knowledge base root.",
        });
      }
      const realRel = toPosixPath(path, path.relative(rootReal, targetReal));
      if (realRel.split("/").some((segment) => isSkippedName(segment))) {
        return yield* new KnowledgeBaseError({
          code: "invalid_path",
          message: "Knowledge base path resolves to a restricted file or directory.",
        });
      }
      if (!hasAllowedExtension(targetReal)) {
        return yield* new KnowledgeBaseError({
          code: "invalid_path",
          message: "Only .md and .txt files can be read from the knowledge base.",
        });
      }
      const statOption = yield* fs.stat(targetReal).pipe(Effect.option);
      if (Option.isNone(statOption) || statOption.value.type !== "File") {
        return yield* new KnowledgeBaseError({
          code: "not_found",
          message: `Knowledge base file "${relPath}" was not found.`,
        });
      }
      const sizeBytes = Number(statOption.value.size);
      if (!Number.isFinite(sizeBytes) || sizeBytes > MAX_FILE_BYTES) {
        return yield* new KnowledgeBaseError({
          code: "invalid_path",
          message: `Knowledge base file "${relPath}" exceeds the ${MAX_FILE_BYTES} byte limit.`,
        });
      }
      const rawContent = yield* fs.readFileString(targetReal).pipe(
        Effect.mapError(
          (cause) =>
            new KnowledgeBaseError({
              code: "io_error",
              message: `Could not read knowledge base file "${relPath}".`,
              cause,
            }),
        ),
      );
      const maxChars = clampInt(input.maxChars, DEFAULT_READ_MAX_CHARS, 1, MAX_READ_CHARS);
      const truncated = rawContent.length > maxChars;
      return {
        path: relPath,
        content: truncated ? rawContent.slice(0, maxChars) : rawContent,
        truncated,
        sizeBytes,
      };
    });

  return {
    search,
    read,
    list,
  } satisfies KnowledgeBaseServiceShape;
});

export const layer = Layer.effect(KnowledgeBaseService, makeKnowledgeBaseService);
