import { DEFAULT_INBOX_STATE } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  inboxPut,
  inboxReadAll,
  inboxRemove,
  legacyInboxOpsByEnvironment,
  markBellRead,
  resolveInboxState,
  useInboxStateStore,
} from "./inboxStateStore";

const now = Date.parse("2026-11-10T10:00:00.000Z");
const keys = (environmentId: string, list: "notNow" | "bellRead" = "notNow") =>
  resolveInboxState(useInboxStateStore.getState(), environmentId, Date.now())[list].map(
    (entry) => entry.key,
  );

beforeEach(() => {
  useInboxStateStore.setState({ server: {}, pending: {}, migrated: false });
});

describe("inbox state on this device", () => {
  it("shows a change at once, before the server has it, and per environment", () => {
    inboxPut("env-1", "notNow", "task-a");
    expect(keys("env-1")).toEqual(["task-a"]);
    expect(keys("env-2")).toEqual([]);
    expect(resolveInboxState(useInboxStateStore.getState(), null, now)).toBe(DEFAULT_INBOX_STATE);

    inboxRemove("env-1", "notNow", "task-a");
    expect(keys("env-1")).toEqual([]);
  });

  it("drops only what the server saved, keeping a change made while the save was on its way", () => {
    inboxPut("env-1", "notNow", "task-a");
    const sent = useInboxStateStore.getState().pending["env-1"] ?? [];
    const saved = resolveInboxState(useInboxStateStore.getState(), "env-1", Date.now());
    inboxPut("env-1", "notNow", "task-b");

    useInboxStateStore.getState().saved("env-1", sent, saved);
    const state = useInboxStateStore.getState();
    expect(state.server["env-1"]?.notNow.map((entry) => entry.key)).toEqual(["task-a"]);
    expect(state.pending["env-1"]?.map((op) => (op.op === "readAll" ? null : op.key))).toEqual([
      "task-b",
    ]);
    expect(keys("env-1")).toEqual(["task-a", "task-b"]);
  });

  it("takes another device's change from the server and still applies its own on top", () => {
    inboxPut("env-1", "notNow", "mine");
    useInboxStateStore.getState().setServer("env-1", {
      ...DEFAULT_INBOX_STATE,
      notNow: [{ key: "theirs", at: new Date().toISOString() }],
    });
    expect(keys("env-1")).toEqual(["theirs", "mine"]);
  });

  it("marks one bell entry read, and Mark All Read clears the single marks", () => {
    markBellRead("env-1", "thread-1", "signature");
    expect(keys("env-1", "bellRead")).toEqual(["thread-1"]);
    inboxReadAll("env-1", "2026-11-10T10:00:00.000Z");
    const state = resolveInboxState(useInboxStateStore.getState(), "env-1", now);
    expect(state.bellRead).toEqual([]);
    expect(state.bellReadBefore).toBe("2026-11-10T10:00:00.000Z");
  });
});

describe("legacyInboxOpsByEnvironment", () => {
  const stored: Record<string, string> = {
    "t3:agents:task-actions": JSON.stringify({ state: { notNow: ["task-a", 7], handled: {} } }),
    "wb-director2-voice-asks-done": JSON.stringify([12, "x"]),
    "workbench:profiles:v1": JSON.stringify({
      state: {
        dismissedAttention: {
          [JSON.stringify(["env-2", "thread-9"])]: "sig",
          broken: "sig",
        },
      },
    }),
  };
  const read = (key: string) => stored[key] ?? null;
  const summary = (ops: ReadonlyArray<unknown> | undefined) =>
    (ops ?? []).map((op) => {
      const put = op as { list: string; key: string };
      return `${put.list}:${put.key}`;
    });

  it("moves the old lists to every known environment and read marks to their own", () => {
    const ops = legacyInboxOpsByEnvironment(read, ["env-1"], "2026-11-10T10:00:00.000Z");
    expect(summary(ops["env-1"])).toEqual(["notNow:task-a", "voiceAsksDone:12"]);
    expect(summary(ops["env-2"])).toEqual(["bellRead:thread-9"]);
  });

  it("is nothing on a device that never kept any, or kept something unreadable", () => {
    expect(legacyInboxOpsByEnvironment(() => null, ["env-1"], "2026-11-10T10:00:00.000Z")).toEqual(
      {},
    );
    expect(legacyInboxOpsByEnvironment(() => "{not json", ["env-1"], "now")).toEqual({});
  });
});
