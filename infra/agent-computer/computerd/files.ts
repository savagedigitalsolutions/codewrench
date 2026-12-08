// @effect-diagnostics nodeBuiltinImport:off - computerd runs alone in the container image with only Node built-ins, no Effect.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/**
 * Resolves a path the server asked for to a real path inside the computer's home, or undefined.
 * Relative paths only, no "..", and symlinks may not lead out of home.
 */
export const resolveInHome = async (
  home: string,
  requested: string,
  mode: "read" | "write",
): Promise<string | undefined> => {
  if (requested.length === 0 || requested.length > 1024 || requested.includes("\0"))
    return undefined;
  if (NodePath.isAbsolute(requested)) return undefined;
  const normalized = NodePath.normalize(requested);
  if (normalized === ".." || normalized.startsWith(`..${NodePath.sep}`) || normalized === ".") {
    return undefined;
  }
  const realHome = await NodeFSP.realpath(home);
  const inside = (path: string) =>
    path === realHome || path.startsWith(`${realHome}${NodePath.sep}`);
  const target = NodePath.join(realHome, normalized);
  if (mode === "read") {
    const real = await NodeFSP.realpath(target).catch(() => undefined);
    return real !== undefined && inside(real) ? real : undefined;
  }
  const parent = NodePath.dirname(target);
  // Check the deepest folder that already exists before creating any, so a symlink in the
  // path cannot make mkdir create folders outside home.
  let existingAncestor = parent;
  while (
    !(await NodeFSP.lstat(existingAncestor).then(
      () => true,
      () => false,
    ))
  ) {
    existingAncestor = NodePath.dirname(existingAncestor);
  }
  if (!inside(await NodeFSP.realpath(existingAncestor))) return undefined;
  await NodeFSP.mkdir(parent, { recursive: true });
  const realParent = await NodeFSP.realpath(parent);
  if (!inside(realParent)) return undefined;
  const existing = await NodeFSP.lstat(target).catch(() => undefined);
  if (existing !== undefined && !existing.isFile()) return undefined;
  return NodePath.join(realParent, NodePath.basename(target));
};
