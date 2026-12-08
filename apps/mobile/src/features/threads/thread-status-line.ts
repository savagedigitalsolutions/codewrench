import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";

/**
 * The one status line under an open conversation. Saved messages stay on screen whatever the
 * connection does, so the line says what is happening in a few words instead of a second
 * floating banner: a connection problem when there is one, "Updating…" while a connected thread
 * takes a while to catch up, and otherwise the session's own status.
 */
export type ThreadStatusLine =
  | { readonly kind: "connection"; readonly text: string; readonly retry: boolean }
  | { readonly kind: "updating"; readonly text: string }
  | { readonly kind: "session" };

/** A reconnect that finishes within this long is never reported; most do. */
export const CONNECTION_STATUS_SHOW_DELAY_MS = 2_500;

export function threadConnectionText(input: {
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly connectionError: string | null;
  readonly environmentLabel: string | null;
}): { readonly text: string; readonly retry: boolean } | null {
  const name = input.environmentLabel ?? "your computer";
  switch (input.connectionPhase) {
    case "connected":
      return null;
    case "connecting":
    case "reconnecting":
      return input.connectionError === null
        ? { text: `Reconnecting to ${name}…`, retry: false }
        : { text: `Can't reach ${name} · Retrying`, retry: true };
    case "offline":
      return { text: "Offline · Showing saved messages", retry: false };
    case "unsupported":
      return { text: `Update CodeWrench to connect to ${name}`, retry: false };
    case "error":
    case "available":
      return { text: `Can't reach ${name}`, retry: true };
  }
}

export function resolveThreadStatusLine(input: {
  /** The connection problem, once it has lasted past the show delay; null otherwise. */
  readonly connection: { readonly text: string; readonly retry: boolean } | null;
  /**
   * False once catching up with the server has lasted past the show delay. A
   * shorter catch-up keeps showing the saved session status.
   */
  readonly statusConfirmed: boolean;
  /** The connection is down right now, whether or not that has been shown yet. */
  readonly disconnected: boolean;
}): ThreadStatusLine {
  if (input.connection !== null) return { kind: "connection", ...input.connection };
  if (!input.statusConfirmed) {
    return { kind: "updating", text: input.disconnected ? "Connecting…" : "Updating…" };
  }
  return { kind: "session" };
}

export function shouldShowThreadStatusLine(input: {
  readonly statusLine: ThreadStatusLine;
  readonly sessionStatusKind: string;
  readonly subagentCount: number;
}): boolean {
  if (input.statusLine.kind !== "session") {
    return true;
  }
  return input.sessionStatusKind !== "idle" || input.subagentCount > 0;
}
