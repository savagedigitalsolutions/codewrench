import {
  reportClientError,
  type ClientErrorReport,
} from "@t3tools/client-runtime/rpc/client-error-report";
import Constants from "expo-constants";
import { File, Paths } from "expo-file-system";
import * as Updates from "expo-updates";
import { Platform } from "react-native";

const PENDING_FILE = "pending-error-report.json";

/** "ios 0.0.21 · update c434cd30", so a report names the bundle that hit it. */
function appLabel(): string {
  const version = Constants.expoConfig?.version ?? "?";
  const update = Updates.isEmbeddedLaunch || !Updates.updateId ? "built-in" : Updates.updateId;
  return `${Platform.OS} ${version} · update ${update.slice(0, 8)}`;
}

function pendingFile(): File {
  return new File(Paths.document, PENDING_FILE);
}

/** A report from an error value, trimmed to what the server log keeps. */
export function clientErrorReportFrom(
  kind: ClientErrorReport["kind"],
  error: unknown,
  occurredAt: number,
  extraStack?: string,
): ClientErrorReport {
  const message =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "Unknown error");
  const stack = [error instanceof Error ? error.stack : undefined, extraStack]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n--\n");
  return { kind, message, ...(stack ? { stack } : {}), occurredAt, app: appLabel() };
}

/**
 * Hands a report to the next socket the app opens. It is also written to disk first, because
 * a fatal error ends the app before any socket opens; the next launch sends it then.
 */
export function recordClientError(report: ClientErrorReport): void {
  try {
    // Synchronous on purpose: a fatal handler gets no second chance.
    pendingFile().write(JSON.stringify(report));
  } catch {
    // The in-memory copy still goes out if the app survives.
  }
  reportClientError(report, () => {
    try {
      pendingFile().delete();
    } catch {
      // Already gone.
    }
  });
}

/** Sends what the previous run left behind, then reports uncaught errors from now on. */
export function installErrorReporting(): void {
  try {
    const file = pendingFile();
    if (file.exists) {
      const report = JSON.parse(file.textSync()) as ClientErrorReport;
      if (typeof report?.message === "string" && typeof report.kind === "string") {
        recordClientError(report);
      }
    }
  } catch {
    // A corrupt leftover is not worth a crash of its own.
  }
  const errorUtils = (
    globalThis as {
      ErrorUtils?: {
        getGlobalHandler: () => (error: unknown, isFatal?: boolean) => void;
        setGlobalHandler: (handler: (error: unknown, isFatal?: boolean) => void) => void;
      };
    }
  ).ErrorUtils;
  if (!errorUtils) return;
  const previous = errorUtils.getGlobalHandler();
  errorUtils.setGlobalHandler((error, isFatal) => {
    recordClientError(clientErrorReportFrom(isFatal ? "fatal" : "error", error, Date.now()));
    previous(error, isFatal);
  });
}
