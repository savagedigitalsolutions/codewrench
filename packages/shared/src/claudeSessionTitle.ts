// Claude records slash commands and local CLI output as user messages, sometimes
// without isMeta. Only recognize its known leading wrappers, not arbitrary XML.
const metadataPrefix =
  /^<(?:command-message|command-name|command-args|local-command-caveat|local-command-stdout|local-command-stderr|system-reminder)>/u;
const metadataBlock =
  /<(command-message|command-name|command-args|local-command-caveat|local-command-stdout|local-command-stderr|system-reminder)>[\s\S]*?(?:<\/\1>|$)/gu;

export function claudeSessionTitleParts(text: string): {
  request: string;
  command: string;
} {
  const trimmed = text.trim();
  if (!metadataPrefix.test(trimmed)) return { request: trimmed, command: "" };
  const args = /<command-args>([\s\S]*?)(?:<\/command-args>|$)/u.exec(trimmed)?.[1]?.trim();
  const name = /<command-name>([^<]*)/u.exec(trimmed)?.[1]?.trim();
  const message = /<command-message>([^<]*)/u.exec(trimmed)?.[1]?.trim();
  const command = name || message || "";
  return {
    request: args || trimmed.replace(metadataBlock, "").trim(),
    command: command ? `/${command.replace(/^\//u, "")}` : "",
  };
}

/** Presentation only: never persist a replacement over a user's saved title. */
export function importedClaudeDisplayTitle(thread: {
  readonly id: string;
  readonly historyOrigin?: string | undefined;
  readonly title: string;
}): string {
  if (
    !thread.id.startsWith("import:") ||
    thread.historyOrigin !== "v1_import" ||
    !metadataPrefix.test(thread.title.trim())
  )
    return thread.title;
  const { request, command } = claudeSessionTitleParts(thread.title);
  return (request || command || "Imported Claude session").split("\n")[0]!.slice(0, 100).trim();
}
