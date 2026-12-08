/**
 * Whether a file path looks like it holds secrets: env files, anything in a `.secrets`
 * folder, credential files, private keys and SSH keys. The file viewer hides such a file
 * until the person asks to see it, and never hands its text to an agent.
 *
 * Errs toward hiding: a false positive costs one click, a false negative shows a key.
 */
export function isSensitiveFilePath(filePath: string): boolean {
  const segments = filePath
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  const name = segments.at(-1);
  if (name === undefined) return false;
  if (segments.slice(0, -1).includes(".secrets") || name === ".secrets") return true;
  if (name === ".env" || name.startsWith(".env.") || name.endsWith(".env")) return true;
  if (name.includes("credentials")) return true;
  if (name.startsWith("id_")) return true;
  if (name === ".netrc" || name === ".pgpass" || name === ".npmrc") return true;
  return SENSITIVE_EXTENSIONS.some((extension) => name.endsWith(extension));
}

const SENSITIVE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx"] as const;
