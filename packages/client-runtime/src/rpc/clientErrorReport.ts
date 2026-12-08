/**
 * An error this client hit, carried to the server on the next socket upgrade as
 * `clientError*` query params so the server's log holds it. Riding the upgrade reuses the
 * connection's own authentication (direct, tunnel or relay) and needs no endpoint; old
 * servers ignore the params. One report waits at a time; a newer one replaces it.
 */
export interface ClientErrorReport {
  /** `fatal`: the app crashed. `error`: an uncaught error it survived. `render`: a screen failed to draw. */
  readonly kind: "fatal" | "error" | "render";
  readonly message: string;
  readonly stack?: string | undefined;
  readonly occurredAt: number;
  /** Which build hit it, e.g. "ios 0.0.21 · update c434cd30". */
  readonly app?: string | undefined;
}

const MAX_MESSAGE_LENGTH = 300;
const MAX_STACK_LENGTH = 1_500;
const MAX_APP_LENGTH = 80;

let pending: {
  readonly report: ClientErrorReport;
  readonly onDelivered: (() => void) | undefined;
} | null = null;

/** Holds a report for the next socket that opens; `onDelivered` runs once a server took it. */
export function reportClientError(report: ClientErrorReport, onDelivered?: () => void): void {
  pending = { report, onDelivered };
}

export function peekClientErrorReport(): ClientErrorReport | null {
  return pending?.report ?? null;
}

/** Called when a socket that carried `report` opened; a newer report stays pending. */
export function markClientErrorReportDelivered(report: ClientErrorReport): void {
  if (pending?.report !== report) return;
  const { onDelivered } = pending;
  pending = null;
  onDelivered?.();
}

export function appendClientErrorParams(
  socketUrl: string,
  report: ClientErrorReport,
  nowMs: number,
): string {
  const url = new URL(socketUrl);
  url.searchParams.set("clientError", report.kind);
  url.searchParams.set("clientErrorMessage", report.message.slice(0, MAX_MESSAGE_LENGTH));
  if (report.stack) {
    url.searchParams.set("clientErrorStack", report.stack.slice(0, MAX_STACK_LENGTH));
  }
  if (report.app) url.searchParams.set("clientErrorApp", report.app.slice(0, MAX_APP_LENGTH));
  url.searchParams.set(
    "clientErrorAgoMs",
    String(Math.max(0, Math.round(nowMs - report.occurredAt))),
  );
  return url.toString();
}
