import {
  resolveSessionStatus,
  type SessionStatusInput,
} from "@t3tools/client-runtime/state/session-status";

/** A delegation edge describes its original run, not a child's resumed session. */
export function threadAgentSessionStatus(
  child: Omit<SessionStatusInput, "connectionConfirmed"> | undefined,
  connectionConfirmed: boolean,
) {
  if (!connectionConfirmed)
    return { status: "reconnecting", label: "Reconnecting—status unavailable" };
  if (!child) return { status: "unknown", label: "Status unavailable" };
  const session = resolveSessionStatus({ ...child, connectionConfirmed });
  const status =
    session.kind === "working" || session.kind === "agents-working"
      ? "running"
      : session.kind === "needs-input"
        ? // A question is not work: Stop is offered only while something under it still runs.
          session.isSpinning
          ? "running"
          : "needs-input"
        : session.kind === "stopped"
          ? "interrupted"
          : session.kind;
  return { status, label: session.label };
}
