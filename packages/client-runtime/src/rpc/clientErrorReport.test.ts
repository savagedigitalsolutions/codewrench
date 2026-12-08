import { describe, expect, it, vi } from "vite-plus/test";

import {
  appendClientErrorParams,
  markClientErrorReportDelivered,
  peekClientErrorReport,
  reportClientError,
} from "./clientErrorReport.ts";

describe("client error reports", () => {
  it("rides the next socket upgrade, bounded, and clears once delivered", () => {
    const delivered = vi.fn();
    const report = {
      kind: "fatal" as const,
      message: "x".repeat(400),
      stack: "at Thread\n".repeat(300),
      occurredAt: 1_000,
      app: "ios 0.0.21 · update c434cd30",
    };
    reportClientError(report, delivered);
    const url = new URL(appendClientErrorParams("wss://host/ws?token=a", report, 61_000));
    expect(url.searchParams.get("token")).toBe("a");
    expect(url.searchParams.get("clientError")).toBe("fatal");
    expect(url.searchParams.get("clientErrorMessage")).toHaveLength(300);
    expect(url.searchParams.get("clientErrorStack")!.length).toBeLessThanOrEqual(1_500);
    expect(url.searchParams.get("clientErrorAgoMs")).toBe("60000");

    const newer = { ...report, kind: "error" as const, message: "later" };
    reportClientError(newer);
    markClientErrorReportDelivered(report);
    expect(peekClientErrorReport()).toBe(newer);
    expect(delivered).not.toHaveBeenCalled();
    markClientErrorReportDelivered(newer);
    expect(peekClientErrorReport()).toBeNull();
  });
});
