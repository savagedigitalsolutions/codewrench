import type { BuildStamp } from "@t3tools/contracts";

declare const __CODEWRENCH_BUILD_COMMIT__: string | undefined;
declare const __CODEWRENCH_BUILD_COMMITTED_AT__: string | undefined;

/**
 * The commit this server was built from (`scripts/lib/build-stamp.ts`), or null when it runs from
 * source or was built without git. Clients compare it with their own build to tell the owner when
 * their app is behind the server.
 */
export const serverBuildStamp = (
  commit: string | undefined = typeof __CODEWRENCH_BUILD_COMMIT__ === "undefined"
    ? undefined
    : __CODEWRENCH_BUILD_COMMIT__,
  committedAt: string | undefined = typeof __CODEWRENCH_BUILD_COMMITTED_AT__ === "undefined"
    ? undefined
    : __CODEWRENCH_BUILD_COMMITTED_AT__,
): BuildStamp | null =>
  commit && committedAt && !Number.isNaN(Date.parse(committedAt)) ? { commit, committedAt } : null;
