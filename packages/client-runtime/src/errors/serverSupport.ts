/** What a screen says when its feature needs a newer CodeWrench server. */
export const SERVER_UPDATE_NEEDED_MESSAGE = "Update the CodeWrench server to use this.";

/** What Tasks (web, phone and Main's headline) says for a server that predates the Tasks list. */
export const TASKS_NEED_SERVER_UPDATE = `The CodeWrench server is too old to list tasks. ${SERVER_UPDATE_NEEDED_MESSAGE}`;

const UNKNOWN_REQUEST_TAG_PREFIX = "Unknown request tag: ";

/**
 * Whether a failure is an older server answering a request it does not know. Effect's RPC server
 * replies to an unknown method with a defect whose message starts "Unknown request tag: "; it can
 * arrive as a plain string or as an error object, depending on how the defect was decoded.
 * Screens should check the server's capability first; this is the safety net behind it.
 */
export function isUnknownRequestError(error: unknown): boolean {
  const message =
    typeof error === "string"
      ? error
      : typeof error === "object" &&
          error !== null &&
          "message" in error &&
          typeof error.message === "string"
        ? error.message
        : null;
  return message !== null && message.trimStart().startsWith(UNKNOWN_REQUEST_TAG_PREFIX);
}
