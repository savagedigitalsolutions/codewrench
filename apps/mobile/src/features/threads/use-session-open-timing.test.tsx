import type { LegendListRef } from "@legendapp/list/react-native";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { act, useEffect, useLayoutEffect } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  formatSessionOpenReport,
  sessionOpenFor,
  startSessionOpen,
} from "../diagnostics/session-open";
import { useHomeThreadSelection } from "../home/home-thread-navigation";
import type { PendingThreadFeedEntry } from "./pending-thread-feed";
import { useSessionOpenTiming } from "./use-session-open-timing";

const native = vi.hoisted(() => ({
  change: vi.fn<(state: string) => void>(),
  navigation: { isFocused: () => true, dispatch: vi.fn(), addListener: () => () => {} },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", isPad: false },
  AppState: {
    currentState: "active",
    addEventListener: (_: string, listener: (state: string) => void) => {
      native.change.mockImplementation(listener);
      return { remove: () => native.change.mockReset() };
    },
  },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => native.navigation,
  useFocusEffect: (effect: () => () => void) => useEffect(effect, [effect]),
}));

const environmentId = EnvironmentId.make("private-environment");
const id = ThreadId.make("private-thread");
const key = `${environmentId}:${id}`;
const rows = [
  { type: "thinking" },
  { type: "message", pendingMessage: {}, message: { text: "private-draft" } },
  { type: "message", message: { text: "private-message", projectedItem: {} } },
] as PendingThreadFeedEntry[];
const viewport = { start: 0, end: 2, data: rows, scrollLength: 600 };
const list = { current: { getState: () => viewport } as unknown as LegendListRef };
let callbacks: ReturnType<typeof useSessionOpenTiming>;
let renderer: ReactTestRenderer;

function Picker() {
  const select = useHomeThreadSelection();
  useLayoutEffect(() => select({ environmentId, id }), [select]);
  return null;
}

function Feed(props: Pick<EnvironmentThreadState, "status" | "resumeCompletion">) {
  const timing = useSessionOpenTiming(
    key,
    props.status === "empty" ? "empty" : "filled",
    list,
    rows,
    {
      ...props,
      data: props.status === "empty" ? Option.none() : Option.some({}),
    } as EnvironmentThreadState,
  );
  useLayoutEffect(() => {
    callbacks = timing;
  });
  return null;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  viewport.end = 2;
  await act(() => {
    renderer = create(<Picker />);
  });
});
afterEach(async () => {
  await act(() => renderer.unmount());
  sessionOpenFor(key)?.cancel();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("times visible retained rows and the later confirmed commit from the original selection", async () => {
  const before = formatSessionOpenReport();
  vi.advanceTimersByTime(30);
  await act(() => renderer.update(<Feed status="live" resumeCompletion="pending" />));
  callbacks?.onViewableItemsChanged();
  expect(formatSessionOpenReport()).toBe(before);
  viewport.end = 1;
  callbacks?.onLoad();
  expect(formatSessionOpenReport()).toBe(before);
  vi.advanceTimersByTime(12);
  viewport.end = 2;
  callbacks?.onViewableItemsChanged();
  vi.advanceTimersByTime(20);
  callbacks?.onViewableItemsChanged();
  await act(() => renderer.update(<Feed status="synchronizing" resumeCompletion="pending" />));
  expect(formatSessionOpenReport()).toContain("First Rows 42 ms (cached), Synced unconfirmed");
  vi.advanceTimersByTime(18);
  await act(() => renderer.update(<Feed status="live" resumeCompletion="confirmed" />));
  const report = formatSessionOpenReport();
  expect(report).toContain("First Rows 42 ms (cached), Synced 80 ms");
  expect(report).not.toContain("private-");
  expect(sessionOpenFor(key)).toBeNull();
});

it("waits for the filled list to load when the server confirms before rows appear", async () => {
  const before = formatSessionOpenReport();
  await act(() => renderer.update(<Feed status="empty" />));
  callbacks?.onLoad();
  await act(() => renderer.update(<Feed status="live" resumeCompletion="confirmed" />));
  expect(formatSessionOpenReport()).toBe(before);
  vi.advanceTimersByTime(37);
  callbacks?.onLoad();
  expect(formatSessionOpenReport()).toContain("First Rows 37 ms (confirmed), Synced 37 ms");
});

it("ignores deleted detail and callbacks after leaving a conversation", async () => {
  const before = formatSessionOpenReport();
  await act(() => renderer.update(<Feed status="deleted" />));
  callbacks?.onLoad();
  await act(() => renderer.unmount());
  expect(sessionOpenFor(key)).toBeNull();
  expect(formatSessionOpenReport()).toBe(before);
});

it("does not attribute a stale callback to a repeat selection or a different environment", async () => {
  const before = formatSessionOpenReport();
  await act(() => renderer.update(<Feed status="cached" />));
  expect(sessionOpenFor("other:private-thread")).toBeNull();
  startSessionOpen(environmentId, id);
  callbacks?.onLoad();
  expect(formatSessionOpenReport()).toBe(before);
  vi.advanceTimersByTime(60_000);
  expect(sessionOpenFor(key)).toBeNull();
});

it("stops on background and never reports a late sync", async () => {
  await act(() => renderer.update(<Feed status="synchronizing" resumeCompletion="pending" />));
  callbacks?.onLoad();
  const before = formatSessionOpenReport();
  expect(before).toContain("(syncing), Synced unconfirmed");
  native.change("background");
  await act(() => renderer.update(<Feed status="live" resumeCompletion="confirmed" />));
  expect(formatSessionOpenReport()).toBe(before);
});

it("bounds local history and distinguishes a cold confirmed open from a legacy server", () => {
  for (let i = 0; i < 11; i++) {
    startSessionOpen(environmentId, id);
    vi.advanceTimersByTime(i);
    sessionOpenFor(key)?.visible("confirmed");
  }
  startSessionOpen(environmentId, id);
  sessionOpenFor(key)?.visible("legacy");
  const report = formatSessionOpenReport();
  expect(report.match(/First Rows/g)).toHaveLength(10);
  expect(report).toContain("First Rows 10 ms (confirmed), Synced 10 ms");
  expect(report).toContain("(legacy), Synced unconfirmed");
  expect(report).not.toContain("First Rows 1 ms");
});
