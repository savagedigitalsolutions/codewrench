import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/unstable/http";

import * as VcsProcess from "../vcs/VcsProcess.ts";

/** Serves one Git object. Its type and size were checked when the URL was signed, and an object
    never changes under its id. */
export const gitBlobResponse = Effect.fn("GitBlobResponse.gitBlobResponse")(function* (asset: {
  readonly cwd: string;
  readonly objectId: string;
  readonly mimeType: string;
  readonly expiresAt: number;
}) {
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const chunks: Uint8Array[] = [];
  yield* vcsProcess.run({
    operation: "GitBlobResponse.gitBlobResponse",
    command: "git",
    cwd: asset.cwd,
    args: ["cat-file", "blob", asset.objectId],
    // The image is collected as bytes; the decoded text copy is not used.
    maxOutputBytes: 1,
    outputMode: "truncate",
    onStdoutChunk: (chunk) => {
      chunks.push(chunk);
    },
  });
  const remainingSeconds = Math.floor((asset.expiresAt - (yield* Clock.currentTimeMillis)) / 1000);
  return HttpServerResponse.uint8Array(Buffer.concat(chunks), {
    contentType: asset.mimeType,
    headers: {
      "cache-control":
        remainingSeconds > 0 ? `private, max-age=${remainingSeconds}` : "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
});
