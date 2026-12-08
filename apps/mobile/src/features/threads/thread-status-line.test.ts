import { describe, expect, it } from "vite-plus/test";

import {
  resolveThreadStatusLine,
  shouldShowThreadStatusLine,
  threadConnectionText,
} from "./thread-status-line";

describe("threadConnectionText", () => {
  it("says nothing while connected", () => {
    expect(
      threadConnectionText({
        connectionPhase: "connected",
        connectionError: null,
        environmentLabel: "remote-server",
      }),
    ).toBeNull();
  });

  it("names the computer it cannot reach and offers Retry after a failure", () => {
    expect(
      threadConnectionText({
        connectionPhase: "reconnecting",
        connectionError: "socket closed",
        environmentLabel: "remote-server",
      }),
    ).toEqual({ text: "Can't reach remote-server · Retrying", retry: true });
  });

  it("keeps a plain reconnect calm and without Retry", () => {
    expect(
      threadConnectionText({
        connectionPhase: "connecting",
        connectionError: null,
        environmentLabel: "MacBook Air",
      }),
    ).toEqual({ text: "Reconnecting to MacBook Air…", retry: false });
  });

  it("tells an offline phone its saved messages are what it sees", () => {
    expect(
      threadConnectionText({
        connectionPhase: "offline",
        connectionError: null,
        environmentLabel: null,
      }),
    ).toEqual({ text: "Offline · Showing saved messages", retry: false });
  });
});

describe("resolveThreadStatusLine", () => {
  it("reports a lasting connection problem first", () => {
    expect(
      resolveThreadStatusLine({
        connection: { text: "Can't reach remote-server", retry: true },
        statusConfirmed: false,
        disconnected: true,
      }),
    ).toEqual({ kind: "connection", text: "Can't reach remote-server", retry: true });
  });

  it("says Updating while a connected thread catches up, not Reconnecting", () => {
    expect(
      resolveThreadStatusLine({ connection: null, statusConfirmed: false, disconnected: false }),
    ).toEqual({
      kind: "updating",
      text: "Updating…",
    });
  });

  it("hands back to the session status once it is confirmed", () => {
    expect(
      resolveThreadStatusLine({ connection: null, statusConfirmed: true, disconnected: false }),
    ).toEqual({
      kind: "session",
    });
  });

  it("says Connecting, not Updating, while a reconnect is still short of being reported", () => {
    expect(
      resolveThreadStatusLine({ connection: null, statusConfirmed: false, disconnected: true }),
    ).toEqual({
      kind: "updating",
      text: "Connecting…",
    });
  });
});

describe("shouldShowThreadStatusLine", () => {
  it("hides the strip when the session is idle and there are no subagents", () => {
    expect(
      shouldShowThreadStatusLine({
        statusLine: { kind: "session" },
        sessionStatusKind: "idle",
        subagentCount: 0,
      }),
    ).toBe(false);
  });

  it("keeps the strip visible when idle if subagents exist", () => {
    expect(
      shouldShowThreadStatusLine({
        statusLine: { kind: "session" },
        sessionStatusKind: "idle",
        subagentCount: 2,
      }),
    ).toBe(true);
  });

  it("keeps the strip visible for active session states and connection or updating notices", () => {
    expect(
      shouldShowThreadStatusLine({
        statusLine: { kind: "session" },
        sessionStatusKind: "running",
        subagentCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldShowThreadStatusLine({
        statusLine: { kind: "updating", text: "Updating…" },
        sessionStatusKind: "idle",
        subagentCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldShowThreadStatusLine({
        statusLine: { kind: "connection", text: "Offline · Showing saved messages", retry: false },
        sessionStatusKind: "idle",
        subagentCount: 0,
      }),
    ).toBe(true);
  });
});
