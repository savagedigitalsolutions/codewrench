import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ensureGuestWorkspaceFolder, isInsideFolder } from "./GuestWorkspaceFolders.ts";
import { WorkspaceHostFileForbiddenError } from "./WorkspaceFileSystem.ts";

describe("isInsideFolder", () => {
  it("accepts the folder and its children only", () => {
    expect(isInsideFolder("/srv/project", "/srv/project")).toBe(true);
    expect(isInsideFolder("/srv/project/src", "/srv/project")).toBe(true);
    expect(isInsideFolder("/srv/project-other", "/srv/project")).toBe(false);
    expect(isInsideFolder("/", "/srv/project")).toBe(false);
  });
});

it.layer(NodeServices.layer)("ensureGuestWorkspaceFolder", (it) => {
  it.effect("lets a guest use a CodeWrench folder and refuses any other", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const project = yield* fileSystem.makeTempDirectoryScoped({ prefix: "guest-project-" });
      const elsewhere = yield* fileSystem.makeTempDirectoryScoped({ prefix: "guest-elsewhere-" });
      yield* fileSystem.makeDirectory(path.join(project, "src"));

      yield* ensureGuestWorkspaceFolder({ cwd: project, relativePath: "a.md" }, [project]);
      yield* ensureGuestWorkspaceFolder({ cwd: path.join(project, "src"), relativePath: "a.md" }, [
        project,
      ]);

      for (const cwd of ["/", elsewhere, path.join(project, ".."), "relative/folder"]) {
        const error = yield* ensureGuestWorkspaceFolder({ cwd, relativePath: "etc/passwd" }, [
          project,
        ]).pipe(Effect.flip);
        expect(error).toBeInstanceOf(WorkspaceHostFileForbiddenError);
      }
    }).pipe(Effect.scoped),
  );
});
