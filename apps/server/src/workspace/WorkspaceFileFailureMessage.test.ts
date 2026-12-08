import { describe, expect, it } from "@effect/vitest";

import { describeWorkspaceFileFailure } from "./WorkspaceFileFailureMessage.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const cwd = "/home/developer/.codewrench/scratch/thread";

function missing(relativePath: string, foundAt?: string) {
  return new WorkspaceFileSystem.WorkspaceFileSystemOperationError({
    workspaceRoot: cwd,
    relativePath,
    resolvedPath: relativePath,
    operationPath: relativePath,
    operation: "realpath-target",
    cause: Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    ...(foundAt ? { foundAt } : {}),
  });
}

function describeOn(
  error: Parameters<typeof describeWorkspaceFileFailure>[0]["error"],
  requestedPath: string,
  options: { hostPlatform?: string; action?: "open" | "save" } = {},
) {
  return describeWorkspaceFileFailure({
    requestedPath,
    cwd,
    hostName: "build-host",
    hostPlatform: options.hostPlatform ?? "linux",
    action: options.action ?? "open",
    error,
  });
}

describe("describeWorkspaceFileFailure", () => {
  it("says a /Users path is on the Mac, not the server", () => {
    const requestedPath = "/Users/developer/knowledge-base/.secrets/credentials.env";
    const message = describeOn(missing(requestedPath), requestedPath);
    expect(message).toBe(
      `'${requestedPath}' is on your Mac, not on build-host. Open CodeWrench on the Mac (or add the Mac in Settings → Connections) to view it.`,
    );
    expect(message).not.toContain("ask the agent");
  });

  it("says a drive-letter path is on a Windows PC", () => {
    const requestedPath = "C:\\Users\\owner\\notes.md";
    expect(describeOn(missing(requestedPath), requestedPath)).toContain(
      "is on your Windows PC, not on build-host",
    );
  });

  it("says an absolute path is missing from this host when it could be here", () => {
    const requestedPath = "/home/developer/knowledge-base/.secrets/credentials.env";
    expect(describeOn(missing(requestedPath), requestedPath)).toBe(
      `'${requestedPath}' does not exist on build-host.`,
    );
    expect(
      describeOn(missing("/Users/owner/notes.md"), "/Users/owner/notes.md", {
        hostPlatform: "darwin",
      }),
    ).toBe("'/Users/owner/notes.md' does not exist on build-host.");
  });

  it("names the home-folder copy of a relative path that is not in the thread's folder", () => {
    expect(
      describeOn(
        missing("knowledge-base/notes.md", "/home/developer/knowledge-base/notes.md"),
        "knowledge-base/notes.md",
      ),
    ).toBe(
      `'knowledge-base/notes.md' is not in this thread's folder (${cwd}). It is at /home/developer/knowledge-base/notes.md on build-host.`,
    );
    expect(describeOn(missing("notes.md"), "notes.md")).toBe(
      `'notes.md' is not in this thread's folder (${cwd}) on build-host.`,
    );
  });

  it("tells a guest the file is the owner's to open", () => {
    const requestedPath = "/etc/hosts";
    expect(
      describeOn(
        new WorkspaceFileSystem.WorkspaceHostFileForbiddenError({
          workspaceRoot: cwd,
          relativePath: requestedPath,
        }),
        requestedPath,
      ),
    ).toBe(
      `Only the owner of this CodeWrench can open '/etc/hosts': it is outside this thread's folder (${cwd}).`,
    );
    expect(
      describeOn(
        new WorkspacePaths.WorkspacePathOutsideRootError({
          workspaceRoot: cwd,
          relativePath: requestedPath,
        }),
        requestedPath,
        { action: "save" },
      ),
    ).toContain("Only the owner of this CodeWrench can save");
  });

  it("names a permission problem as one", () => {
    const error = new WorkspaceFileSystem.WorkspaceFileSystemOperationError({
      workspaceRoot: cwd,
      relativePath: "/root/notes.md",
      resolvedPath: "/root/notes.md",
      operationPath: "/root/notes.md",
      operation: "open",
      cause: Object.assign(new Error("EACCES"), { code: "EACCES" }),
    });
    expect(describeOn(error, "/root/notes.md")).toBe(
      "build-host does not let CodeWrench read '/root/notes.md' (permission denied).",
    );
  });
});
