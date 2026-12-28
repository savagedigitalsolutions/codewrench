import type { ComputerTrust } from "./computerTrust.ts";
import type { HostControlClock } from "./HostControlController.ts";
import type { ServerBinding } from "./serverBinding.ts";

/** How long a server may be missing before a session that rests on its trust ends. */
const MISSING_MS = 30_000;

/**
 * Which server each id stood for when it was last looked up, for the controller's own checks. A
 * lookup finds nothing when the saved connections cannot be read or the app's own server is too
 * busy to answer. Trust never starts a session on that. One already running goes on for 30 seconds,
 * then the server is looked up again and the session ends if it is still missing. A lookup that
 * finds another server ends it at once.
 */
export function createTrustedServers(options: {
  readonly trust: Pick<ComputerTrust, "state" | "follow">;
  /** What trust covers may have changed: end any session it no longer does. */
  readonly onChanged: () => void;
  readonly lookUp: (environmentId: string) => Promise<ServerBinding | null>;
  readonly clock: Pick<HostControlClock, "now" | "setTimeout" | "clearTimeout">;
}) {
  const { clock } = options;
  const latest = new Map<string, ServerBinding | null>();
  const known = new Map<string, ServerBinding>();
  /** Servers that were known and that no lookup has found since. */
  const missing = new Map<string, { readonly since: number; readonly timer: unknown }>();

  const stopWaiting = (environmentId: string) => {
    clock.clearTimeout(missing.get(environmentId)?.timer);
    missing.delete(environmentId);
  };

  const forget = (environmentId: string) => {
    stopWaiting(environmentId);
    known.delete(environmentId);
    options.onChanged();
  };

  const lookAgain = async (environmentId: string) => {
    const wait = missing.get(environmentId);
    const server = await options.lookUp(environmentId).catch(() => null);
    // Another lookup may have found it, or lost it anew, in the meantime.
    if (missing.get(environmentId) !== wait) return;
    if (server) lookedUp(environmentId, server);
    else forget(environmentId);
  };

  const lookedUp = (environmentId: string, server: ServerBinding | null): void => {
    latest.set(environmentId, server);
    if (server) {
      stopWaiting(environmentId);
      known.set(environmentId, server);
      options.trust.follow(server);
      options.onChanged();
      return;
    }
    if (!known.has(environmentId)) return;
    const wait = missing.get(environmentId);
    if (!wait) {
      missing.set(environmentId, {
        since: clock.now(),
        timer: clock.setTimeout(() => void lookAgain(environmentId), MISSING_MS),
      });
    } else if (clock.now() - wait.since > MISSING_MS) forget(environmentId);
  };

  return {
    /** Call with the result of every lookup of `environmentId`. */
    lookedUp,
    /** The server `environmentId` stood for at the last lookup. */
    latest: (environmentId: string): ServerBinding | null => latest.get(environmentId) ?? null,
    /** Looks `environmentId` up again now. */
    identify: async (environmentId: string): Promise<ServerBinding | null> => {
      const server = await options.lookUp(environmentId).catch(() => null);
      lookedUp(environmentId, server);
      return server;
    },
    /** Whether saved trust covers starting a session, or one that is already `running`. */
    covers: (environmentId: string, use: "start" | "running"): boolean =>
      options.trust.state((use === "start" ? latest : known).get(environmentId) ?? null) === "on",
  };
}
