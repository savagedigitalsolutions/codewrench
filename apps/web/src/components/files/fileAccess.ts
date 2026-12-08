import { isSensitiveFilePath } from "@t3tools/shared/sensitiveFilePath";

import { isAbsolutePath } from "~/terminal-links";

export interface FileAccess {
  /** The file can be shown but not changed from here. */
  readonly readOnly: boolean;
  /** The file looks like it holds secrets: hidden until asked, never handed to an agent. */
  readonly sensitive: boolean;
}

/**
 * What the file surface may do with a file. A captured attachment is never edited. A host
 * file outside the thread's folder (an absolute path) is edited by the environment's owner
 * only; the server refuses anyone else's write either way. A file is sensitive when the
 * server says so or its name alone gives it away, so it stays hidden before the read lands.
 */
export function fileAccess(input: {
  readonly relativePath: string | null;
  readonly isAttachment: boolean;
  readonly isOwner: boolean;
  readonly sensitiveFromServer: boolean | undefined;
}): FileAccess {
  const hostPath = input.relativePath !== null && isAbsolutePath(input.relativePath);
  return {
    readOnly: input.isAttachment || (hostPath && !input.isOwner),
    sensitive:
      input.sensitiveFromServer === true ||
      (input.relativePath !== null && isSensitiveFilePath(input.relativePath)),
  };
}

/**
 * Stands in for a hidden file's text: the same lines and lengths, every visible character a
 * dot, so the cover looks like the file without carrying any of its values.
 */
export function maskFileContents(contents: string, maxLines = 40): string {
  return contents
    .split("\n")
    .slice(0, maxLines)
    .map((line) => line.replace(/\S/g, "•"))
    .join("\n");
}
