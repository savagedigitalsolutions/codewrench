// @effect-diagnostics nodeBuiltinImport:off -- Electron main process, one small local record.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

/** Far more accounts and servers than one computer has; at this many nothing new is asked. */
const MAX_ASKED = 512;
/** How often the app brings the question up by itself while the owner has not answered it. */
export const MAX_SHOWINGS = 3;

export type TrustAsked = ReturnType<typeof createTrustAsked>;

/**
 * How often each account saw the app's own question to trust this computer for each server, so that
 * it ends with an answer or after `MAX_SHOWINGS`. It holds fingerprints and grants nothing. Without
 * a file it can write and read, nothing is left to show: no question is better than the same one at
 * every start.
 */
export function createTrustAsked(file: string | undefined) {
  const fingerprint = (account: string, environmentId: string) =>
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify([account, environmentId]))
      .digest("base64url");

  /** Showings used up, by fingerprint. Null when that cannot be told. */
  const load = (): ReadonlyMap<string, number> | null => {
    if (!file) return null;
    try {
      if (!NodeFS.lstatSync(file, { throwIfNoEntry: false })) return new Map();
      const saved: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return null;
      const used = Object.entries(saved);
      return used.every((entry): entry is [string, number] => Number.isInteger(entry[1]))
        ? new Map(used)
        : null;
    } catch {
      return null;
    }
  };

  const save = (used: ReadonlyMap<string, number>): boolean => {
    if (!file || used.size > MAX_ASKED) return false;
    const temporary = `${file}.${NodeCrypto.randomUUID()}`;
    try {
      NodeFS.writeFileSync(temporary, JSON.stringify(Object.fromEntries(used)), {
        mode: 0o600,
        flag: "wx",
      });
      NodeFS.renameSync(temporary, file);
      return true;
    } catch {
      try {
        NodeFS.rmSync(temporary, { force: true });
      } catch {
        // Temporary files are never read.
      }
      return false;
    }
  };

  return {
    /** Whether the owner has not answered yet and may be shown the question again. */
    open: (account: string, environmentId: string): boolean => {
      const used = load();
      return used !== null && (used.get(fingerprint(account, environmentId)) ?? 0) < MAX_SHOWINGS;
    },
    /** Call before each showing. False when it could not be written down: then do not show it. */
    shown: (account: string, environmentId: string): boolean => {
      const used = load();
      const key = fingerprint(account, environmentId);
      const next = (used?.get(key) ?? 0) + 1;
      return used !== null && next <= MAX_SHOWINGS && save(new Map(used).set(key, next));
    },
    /** The owner decided, so the app never brings it up by itself again. */
    answered: (account: string, environmentId: string): void => {
      const used = load();
      const key = fingerprint(account, environmentId);
      if (used !== null && used.get(key) !== MAX_SHOWINGS)
        save(new Map(used).set(key, MAX_SHOWINGS));
    },
  };
}
