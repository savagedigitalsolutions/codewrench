// @effect-diagnostics nodeBuiltinImport:off
/**
 * WorkspaceFileSystem - Effect service contract for workspace file mutations.
 *
 * Owns workspace-root-relative file read/write operations and their associated
 * safety checks and cache invalidation hooks. With host reach (the environment's
 * owner, see `WorkspaceFileReach`) reads and writes also take an absolute path
 * anywhere on the host, and a host write keeps a backup of the file it replaces.
 *
 * @module WorkspaceFileSystem
 */
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import type {
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { isSensitiveFilePath } from "@t3tools/shared/sensitiveFilePath";

import * as ServerConfig from "../config.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024;
/** Saves arrive every half second while typing; one backup per file per window is enough. */
const HOST_FILE_BACKUP_INTERVAL_MS = 10 * 60 * 1000;

/**
 * How far a read or write may reach. `workspace` stays inside the thread's folder, absolute
 * paths included only when they resolve inside it. `host` also reaches any file on the host
 * by absolute path; the RPC layer grants it to the environment's owner only.
 */
export type WorkspaceFileReach = "workspace" | "host";

export class WorkspaceFileSystemOperationError extends Schema.TaggedError<WorkspaceFileSystemOperationError>()(
  "WorkspaceFileSystemOperationError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    operationPath: Schema.String,
    operation: Schema.Literals([
      "realpath-workspace-root",
      "realpath-target",
      "open",
      "stat",
      "read",
      "close",
      "make-directory",
      "write-file",
    ]),
    cause: Schema.Defect(),
    /** The same relative path exists under the host user's home, where the file likely lives. */
    foundAt: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `Workspace file operation '${this.operation}' failed at '${this.operationPath}' for resolved path '${this.resolvedPath}' (requested as '${this.relativePath}' in '${this.workspaceRoot}').`;
  }
}

export class WorkspaceFilePathEscapeError extends Schema.TaggedError<WorkspaceFilePathEscapeError>()(
  "WorkspaceFilePathEscapeError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedWorkspaceRoot: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' resolves outside workspace root '${this.workspaceRoot}': ${this.resolvedPath}`;
  }
}

export class WorkspacePathNotFileError extends Schema.TaggedError<WorkspacePathNotFileError>()(
  "WorkspacePathNotFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' is not a file: ${this.resolvedPath}`;
  }
}

export class WorkspaceBinaryFileError extends Schema.TaggedError<WorkspaceBinaryFileError>()(
  "WorkspaceBinaryFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    byteLength: Schema.Number,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' is binary and cannot be previewed as text.`;
  }
}

/** A session without host reach asked for a file outside the thread's folder. */
export class WorkspaceHostFileForbiddenError extends Schema.TaggedError<WorkspaceHostFileForbiddenError>()(
  "WorkspaceHostFileForbiddenError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
  },
) {
  override get message(): string {
    return `Only the owner can open '${this.relativePath}': it is outside this thread's folder (${this.workspaceRoot}).`;
  }
}

export const WorkspaceFileSystemError = Schema.Union([
  WorkspaceFileSystemOperationError,
  WorkspaceFilePathEscapeError,
  WorkspacePathNotFileError,
  WorkspaceBinaryFileError,
  WorkspaceHostFileForbiddenError,
]);
export type WorkspaceFileSystemError = typeof WorkspaceFileSystemError.Type;

const isWorkspaceFileSystemOperationError = Schema.is(WorkspaceFileSystemOperationError);

/** Service tag for workspace file operations. */
export class WorkspaceFileSystem extends Context.Service<
  WorkspaceFileSystem,
  {
    /**
     * Read a UTF-8 text file relative to the workspace root, or, with host reach, any
     * host file by absolute path.
     */
    readonly readFile: (
      input: ProjectReadFileInput,
      reach: WorkspaceFileReach,
    ) => Effect.Effect<
      ProjectReadFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /**
     * Write a file relative to the workspace root.
     *
     * Creates parent directories as needed and rejects paths that escape the
     * workspace root. With host reach an absolute path writes that host file in
     * place, into an existing folder, after copying the old file to the backups.
     */
    readonly writeFile: (
      input: ProjectWriteFileInput,
      reach: WorkspaceFileReach,
    ) => Effect.Effect<
      ProjectWriteFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
  }
>()("t3/workspace/WorkspaceFileSystem") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const config = yield* ServerConfig.ServerConfig;
  const backupsDir = path.join(config.stateDir, "file-backups");
  const lastBackupAt = new Map<string, number>();

  /**
   * Where a missing workspace-relative file may really be: an agent often names a file
   * relative to its home folder. Only offered with host reach, which could open it anyway.
   */
  const findInHome = (relativePath: string): Promise<string | undefined> => {
    const candidate = path.join(NodeOS.homedir(), relativePath);
    return NodeFSP.stat(candidate).then(
      (stat) => (stat.isFile() ? candidate : undefined),
      () => undefined,
    );
  };

  /**
   * Resolves the file a read targets. Workspace-relative paths must stay inside the
   * root, symlinks included. With host reach an absolute path reads a host file in
   * place, such as a report an agent wrote to a temp directory, with no root check.
   * Without it an absolute path must resolve inside the root like a relative one.
   */
  const escapesRoot = (relativePath: string) =>
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath);

  const resolveReadTarget = Effect.fn("WorkspaceFileSystem.resolveReadTarget")(function* (
    input: ProjectReadFileInput,
    reach: WorkspaceFileReach,
  ) {
    const requestedPath = input.relativePath.trim();
    if (path.isAbsolute(requestedPath) && reach === "host") {
      const realTargetPath = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(requestedPath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: requestedPath,
            operationPath: requestedPath,
            operation: "realpath-target",
            cause,
          }),
      });
      return { relativePath: requestedPath, realTargetPath };
    }

    let relativePath = input.relativePath;
    if (path.isAbsolute(requestedPath)) {
      relativePath = path.relative(input.cwd, requestedPath);
      // A thread folder reached through a symlink is often linked by its real path.
      if (escapesRoot(relativePath)) {
        const realRoot = yield* Effect.promise(() => NodeFSP.realpath(input.cwd).catch(() => null));
        if (realRoot !== null) relativePath = path.relative(realRoot, requestedPath);
      }
      if (escapesRoot(relativePath)) {
        return yield* new WorkspaceHostFileForbiddenError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
        });
      }
    }

    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath,
    });

    const realWorkspaceRoot = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(input.cwd),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    });
    const realTargetPath = yield* Effect.tryPromise({
      // A missing file under host reach also looks for the same path under the home folder.
      try: () =>
        NodeFSP.realpath(target.absolutePath).catch(async (cause: unknown) => {
          const foundAt =
            reach === "host" && !path.isAbsolute(requestedPath)
              ? await findInHome(target.relativePath)
              : undefined;
          throw new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: target.absolutePath,
            operationPath: target.absolutePath,
            operation: "realpath-target",
            cause,
            ...(foundAt ? { foundAt } : {}),
          });
        }),
      catch: (cause) =>
        isWorkspaceFileSystemOperationError(cause)
          ? cause
          : new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: target.absolutePath,
              operationPath: target.absolutePath,
              operation: "realpath-target",
              cause,
            }),
    });
    const relativeRealPath = path.relative(realWorkspaceRoot, realTargetPath);
    if (
      relativeRealPath.startsWith(`..${path.sep}`) ||
      relativeRealPath === ".." ||
      path.isAbsolute(relativeRealPath)
    ) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: realTargetPath,
      });
    }
    return {
      relativePath: path.isAbsolute(requestedPath) ? requestedPath : target.relativePath,
      realTargetPath,
    };
  });

  const readFile: WorkspaceFileSystem["Service"]["readFile"] = Effect.fn(
    "WorkspaceFileSystem.readFile",
  )(function* (input, reach) {
    const target = yield* resolveReadTarget(input, reach);
    const realTargetPath = target.realTargetPath;

    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        // Non-blocking so a FIFO cannot hang the open; the stat below rejects
        // it. Regular files ignore the flag. Windows lacks it.
        try: () =>
          NodeFSP.open(
            realTargetPath,
            NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0),
          ),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: realTargetPath,
            operation: "open",
            cause,
          }),
      }),
      (handle) =>
        Effect.gen(function* () {
          const stat = yield* Effect.tryPromise({
            try: () => handle.stat(),
            catch: (cause) =>
              new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "stat",
                cause,
              }),
          });
          if (!stat.isFile()) {
            return yield* new WorkspacePathNotFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          }

          const bytesToRead = Math.min(stat.size, PROJECT_READ_FILE_MAX_BYTES);
          const buffer = Buffer.alloc(bytesToRead);
          const { bytesRead } = yield* Effect.tryPromise({
            try: () => handle.read(buffer, 0, bytesToRead, 0),
            catch: (cause) =>
              new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "read",
                cause,
              }),
          });
          const fileBytes = buffer.subarray(0, bytesRead);
          if (fileBytes.includes(0)) {
            return yield* new WorkspaceBinaryFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              byteLength: stat.size,
            });
          }

          return {
            relativePath: target.relativePath,
            contents: new TextDecoder("utf-8").decode(fileBytes),
            byteLength: stat.size,
            truncated: stat.size > PROJECT_READ_FILE_MAX_BYTES,
            // Either name counts: a harmless link can point at a key file.
            ...(isSensitiveFilePath(target.relativePath) || isSensitiveFilePath(realTargetPath)
              ? { sensitive: true }
              : {}),
          };
        }),
      (handle) =>
        Effect.tryPromise({
          try: () => handle.close(),
          catch: (cause) =>
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              operationPath: realTargetPath,
              operation: "close",
              cause,
            }),
        }),
    );
  });

  /**
   * Copies a host file aside before it is overwritten, at most once per file per backup
   * window, into `file-backups/<the file's absolute path>/<time>` under the state folder.
   * The folder is private to this user: the copies may hold secrets.
   */
  const backUpHostFile = (realTargetPath: string, now: number): Promise<void> => {
    const last = lastBackupAt.get(realTargetPath);
    if (last !== undefined && now - last < HOST_FILE_BACKUP_INTERVAL_MS) return Promise.resolve();
    const fileBackupsDir = path.join(
      backupsDir,
      ...realTargetPath
        .split(/[\\/]+/)
        .map((segment) => segment.replace(/:$/, ""))
        .filter(Boolean),
    );
    const stamp = DateTime.formatIso(DateTime.makeUnsafe(now)).replaceAll(":", "-");
    return NodeFSP.mkdir(backupsDir, { recursive: true, mode: 0o700 })
      .then(() => NodeFSP.chmod(backupsDir, 0o700))
      .then(() => NodeFSP.mkdir(fileBackupsDir, { recursive: true, mode: 0o700 }))
      .then(() =>
        NodeFSP.copyFile(
          realTargetPath,
          path.join(fileBackupsDir, stamp),
          NodeFS.constants.COPYFILE_EXCL,
        ),
      )
      .then(() => NodeFSP.chmod(path.join(fileBackupsDir, stamp), 0o600))
      .then(() => {
        lastBackupAt.set(realTargetPath, now);
      });
  };

  /**
   * Writes a host file by absolute path: an existing file through its links, after a
   * backup, or a new file in a folder that already exists. Never creates folders.
   */
  const writeHostFile = Effect.fn("WorkspaceFileSystem.writeHostFile")(function* (
    input: ProjectWriteFileInput,
  ) {
    const requestedPath = input.relativePath.trim();
    const fail = (
      operation: "realpath-target" | "stat" | "write-file",
      operationPath: string,
      cause: unknown,
    ) =>
      new WorkspaceFileSystemOperationError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: requestedPath,
        operationPath,
        operation,
        cause,
      });
    const existing = yield* Effect.tryPromise({
      try: () =>
        NodeFSP.realpath(requestedPath).then(
          (realPath) => NodeFSP.stat(realPath).then((stat) => ({ realPath, stat })),
          (cause: NodeJS.ErrnoException) =>
            cause.code === "ENOENT" ? null : Promise.reject(cause),
        ),
      catch: (cause) => fail("realpath-target", requestedPath, cause),
    });
    if (existing && !existing.stat.isFile()) {
      return yield* new WorkspacePathNotFileError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: existing.realPath,
      });
    }
    let targetPath: string;
    if (existing) {
      targetPath = existing.realPath;
      const now = yield* Clock.currentTimeMillis;
      yield* Effect.tryPromise({
        try: () => backUpHostFile(targetPath, now),
        catch: (cause) => fail("write-file", backupsDir, cause),
      });
    } else {
      const parent = path.dirname(requestedPath);
      const realParent = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(parent),
        catch: (cause) => fail("realpath-target", parent, cause),
      });
      targetPath = path.join(realParent, path.basename(requestedPath));
    }
    yield* Effect.tryPromise({
      // A new file that looks like it holds secrets starts readable by this user only.
      try: () =>
        NodeFSP.writeFile(
          targetPath,
          input.contents,
          existing === null && isSensitiveFilePath(targetPath) ? { mode: 0o600 } : {},
        ),
      catch: (cause) => fail("write-file", targetPath, cause),
    });
    return { relativePath: requestedPath };
  });

  const writeFile: WorkspaceFileSystem["Service"]["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input, reach) {
    if (reach === "host" && path.isAbsolute(input.relativePath.trim())) {
      // An absolute path always writes in place with a backup, even inside the root: the
      // request's folder may be a stand-in (a file on another computer names `/`).
      const result = yield* writeHostFile(input);
      const relativeToRoot = path.relative(input.cwd, input.relativePath.trim());
      if (!relativeToRoot.startsWith("..") && !path.isAbsolute(relativeToRoot)) {
        yield* workspaceEntries.refresh(input.cwd);
      }
      return result;
    }
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });

    yield* fileSystem.makeDirectory(path.dirname(target.absolutePath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: target.absolutePath,
            operationPath: path.dirname(target.absolutePath),
            operation: "make-directory",
            cause,
          }),
      ),
    );
    yield* fileSystem.writeFileString(target.absolutePath, input.contents).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: target.absolutePath,
            operationPath: target.absolutePath,
            operation: "write-file",
            cause,
          }),
      ),
    );
    yield* workspaceEntries.refresh(input.cwd);
    return { relativePath: target.relativePath };
  });

  return WorkspaceFileSystem.of({ readFile, writeFile });
});

export const layer = Layer.effect(WorkspaceFileSystem, make);
