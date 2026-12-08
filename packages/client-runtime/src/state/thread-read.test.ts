import { describe, expect, it } from "vite-plus/test";
import { threadIsUnread } from "./thread-read.ts";
import { EnvironmentId, OrchestrationV2ThreadShellJson } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { presentThreadShell } from "./models.ts";
describe("threadIsUnread", () => {
  it("keeps a manual reminder on a running or new session", () => {
    expect(threadIsUnread({ manualUnreadAt: "2026-10-14T12:00:00Z", latestRun: null })).toBe(true);
    expect(
      threadIsUnread({ manualUnreadAt: "2026-10-14T12:00:00Z", latestRun: { completedAt: null } }),
    ).toBe(true);
  });
  it("does not mark imported, never-visited history unread", () => {
    expect(
      threadIsUnread({ latestRun: { completedAt: "2026-10-14T12:00:00Z" }, lastVisitedAt: null }),
    ).toBe(false);
  });
  it("only clears completions actually covered by the read watermark", () => {
    const latestRun = { completedAt: "2026-10-14T12:00:00Z" };
    expect(threadIsUnread({ latestRun, lastVisitedAt: "2026-10-14T11:59:00Z" })).toBe(true);
    expect(threadIsUnread({ latestRun, lastVisitedAt: "2026-10-14T12:00:00Z" })).toBe(false);
  });
});

it("preserves a remote manual reminder through the wire schema and presentation", () => {
  const reminder = DateTime.makeUnsafe("2026-10-19T18:00:00.000Z");
  const wire = Schema.encodeSync(OrchestrationV2ThreadShellJson)({
    ...v2ThreadShell,
    manualUnreadAt: reminder,
  });
  const decoded = Schema.decodeUnknownSync(OrchestrationV2ThreadShellJson)(wire);
  const thread = presentThreadShell(EnvironmentId.make("remote-mac"), decoded);
  expect(thread.manualUnreadAt).toBe("2026-10-19T18:00:00.000Z");
  expect(threadIsUnread(thread)).toBe(true);
});

it("accepts a legacy environment without a manual reminder field", () => {
  const wire = Schema.encodeSync(OrchestrationV2ThreadShellJson)(v2ThreadShell);
  const decoded = Schema.decodeUnknownSync(OrchestrationV2ThreadShellJson)(wire);
  expect(threadIsUnread(presentThreadShell(EnvironmentId.make("legacy-windows"), decoded))).toBe(
    false,
  );
});
