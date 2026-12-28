import { notNowKey, type AgentTasksState } from "@t3tools/client-runtime/operations/agent-tasks";
import { EnvironmentId, RuntimeRequestId, type AgentTaskItem } from "@t3tools/contracts";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AgentTasksSupport } from "../../hooks/useAgentTasksSupport";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
});
vi.stubGlobal("window", dom.window);
vi.stubGlobal("document", dom.window.document);
vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
vi.stubGlobal("HTMLButtonElement", dom.window.HTMLButtonElement);
vi.stubGlobal("Element", dom.window.Element);
vi.stubGlobal("Node", dom.window.Node);
vi.stubGlobal("Event", dom.window.Event);
vi.stubGlobal("MouseEvent", dom.window.MouseEvent);
vi.stubGlobal("localStorage", dom.window.localStorage);

afterAll(() => {
  vi.unstubAllGlobals();
  dom.window.close();
});

const localEnv = EnvironmentId.make("env-local");
const remoteEnv = EnvironmentId.make("env-remote");
const legacyEnv = EnvironmentId.make("env-legacy");
const EMPTY_NOT_NOW: ReadonlySet<string> = new Set<string>();

interface MockLiveDescriptor {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly sections?: ReadonlyArray<string>;
    readonly completedLimit: number;
  };
}

const testState = vi.hoisted(() => {
  const notNowListeners = new Set<() => void>();
  const notifyNotNow = () => {
    for (const listener of notNowListeners) {
      listener();
    }
  };
  const notNowByEnv = new Map<string, ReadonlySet<string>>();
  return {
    supportByEnv: new Map<string, AgentTasksSupport>(),
    tasksByEnv: new Map<string, AgentTasksState | null>(),
    notNowByEnv,
    liveCalls: [] as MockLiveDescriptor[],
    subscribeNotNow: (listener: () => void) => {
      notNowListeners.add(listener);
      return () => {
        notNowListeners.delete(listener);
      };
    },
    notifyNotNow,
    inboxPut: vi.fn((environmentId: string, list: string, key: string, _value?: string) => {
      if (list === "notNow") {
        const next = new Set(notNowByEnv.get(environmentId) ?? EMPTY_NOT_NOW);
        next.add(key);
        notNowByEnv.set(environmentId, next);
        notifyNotNow();
      }
    }),
  };
});

vi.mock("../../hooks/useAgentTasksSupport", () => ({
  useAgentTasksSupport: (environmentId: EnvironmentId | null): AgentTasksSupport =>
    environmentId ? (testState.supportByEnv.get(environmentId) ?? "supported") : "unknown",
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    agentTasksLive: (descriptor: MockLiveDescriptor) => {
      testState.liveCalls.push(descriptor);
      return descriptor;
    },
  },
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (descriptor: MockLiveDescriptor | null) => ({
    data: descriptor ? (testState.tasksByEnv.get(descriptor.environmentId) ?? null) : null,
    error: null,
    isLoading: false,
    refresh: vi.fn(),
  }),
}));

vi.mock("../workbench/inboxStateStore", () => ({
  inboxPut: testState.inboxPut,
}));

vi.mock("../workbench/useNotNow", () => ({
  useNotNow: (environmentId: string | null) => {
    const keys = useSyncExternalStore(testState.subscribeNotNow, () =>
      environmentId ? (testState.notNowByEnv.get(environmentId) ?? EMPTY_NOT_NOW) : EMPTY_NOT_NOW,
    );
    return {
      keys,
      putOff: vi.fn(),
      bringBack: vi.fn(),
    };
  },
}));

import {
  mergeSidebarNeedsYouRows,
  SIDEBAR_NEEDS_YOU_OPEN_STORAGE_KEY,
  SidebarNeedsYou,
} from "./SidebarNeedsYou";

function makeTaskItem(overrides: Partial<AgentTaskItem> = {}): AgentTaskItem {
  return {
    key: "thread:t1",
    section: "needs-you",
    source: "thread",
    title: "Deploy staging preview",
    agentId: null,
    ownerLabel: null,
    need: "approval",
    detail: null,
    startedAt: null,
    updatedAt: "2026-12-08T12:00:00.000Z",
    threadId: "t1",
    ...overrides,
  } as AgentTaskItem;
}

function makeTasksState(needsYou: ReadonlyArray<AgentTaskItem>): AgentTasksState {
  return {
    items: new Map(needsYou.map((item) => [item.key, item])),
    sections: {
      "needs-you": needsYou,
      working: [],
      ready: [],
      scheduled: [],
      completed: [],
    },
    completedTotal: 0,
  };
}

describe("SidebarNeedsYou", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    testState.supportByEnv.clear();
    testState.tasksByEnv.clear();
    testState.notNowByEnv.clear();
    testState.liveCalls.length = 0;
    testState.inboxPut.mockClear();

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      const mountedRoot = root;
      root = null;
      await act(async () => mountedRoot.unmount());
    }
    container.remove();
    window.localStorage.clear();
  });

  it("merges needs-you items across multiple environments, shows environment labels when >1 connected, and routes clicks to the matching environmentId", async () => {
    const localFirst = makeTaskItem({
      key: "thread:shared-id",
      threadId: "shared-id",
      title: "Approve migration",
      need: "approval",
      updatedAt: "2026-12-08T15:00:00.000Z",
      request: {
        id: RuntimeRequestId.make("req-local"),
        kind: "command",
        createdAt: "2026-12-08T15:00:00.000Z",
        respondable: true,
        detail: "pnpm db:migrate",
      },
    });
    const localSecond = makeTaskItem({
      key: "thread:local-2",
      threadId: "local-2",
      title: "Review local plan",
      need: "plan",
      updatedAt: "2026-12-08T14:00:00.000Z",
    });
    const remoteFirst = makeTaskItem({
      key: "thread:shared-id",
      threadId: "shared-id",
      title: "Answer cloud question",
      need: "input",
      updatedAt: "2026-12-08T15:30:00.000Z",
      request: {
        id: RuntimeRequestId.make("req-remote"),
        kind: "user-input",
        createdAt: "2026-12-08T15:30:00.000Z",
        respondable: true,
        detail: null,
      },
    });

    testState.supportByEnv.set(localEnv, "supported");
    testState.supportByEnv.set(remoteEnv, "supported");
    testState.supportByEnv.set(legacyEnv, "unsupported");

    testState.tasksByEnv.set(localEnv, makeTasksState([localFirst, localSecond]));
    testState.tasksByEnv.set(remoteEnv, makeTasksState([remoteFirst]));
    testState.tasksByEnv.set(
      legacyEnv,
      makeTasksState([
        makeTaskItem({ key: "thread:legacy", threadId: "legacy", title: "Should not load" }),
      ]),
    );

    const labels = new Map<EnvironmentId, string>([
      [localEnv, "MacBook"],
      [remoteEnv, "Cloud VM"],
      [legacyEnv, "Legacy Box"],
    ]);
    const onOpenThread = vi.fn();

    await act(async () => {
      root!.render(
        <SidebarNeedsYou
          environmentIds={[localEnv, remoteEnv, legacyEnv]}
          environmentLabelById={labels}
          onOpenThread={onOpenThread}
        />,
      );
    });

    // Only supported environments subscribe to agentTasksLive.
    expect(testState.liveCalls.map((call) => call.environmentId)).toEqual([localEnv, remoteEnv]);
    for (const call of testState.liveCalls) {
      expect(call.input).toEqual({ sections: ["needs-you"], completedLimit: 1 });
    }

    const section = container.querySelector('section[aria-label="Needs you"]');
    expect(section).not.toBeNull();
    const headerButton = section!.querySelector<HTMLButtonElement>(":scope > button");
    expect(headerButton?.textContent).toContain("Needs you (3)");

    const itemButtons = [
      ...section!.querySelectorAll<HTMLButtonElement>("ul > li > button:first-child"),
    ];
    expect(itemButtons.map((button) => button.querySelector("span")?.textContent)).toEqual([
      "Approve migration",
      "Review local plan",
      "Answer cloud question",
    ]);
    expect(itemButtons.map((button) => button.querySelectorAll("span")[1]?.textContent)).toEqual([
      "MacBook · Approval waiting",
      "MacBook · Plan to review",
      "Cloud VM · Question waiting",
    ]);

    await act(async () => {
      itemButtons[0]!.click();
    });
    expect(onOpenThread).toHaveBeenLastCalledWith(localEnv, "shared-id");

    await act(async () => {
      itemButtons[2]!.click();
    });
    expect(onOpenThread).toHaveBeenLastCalledWith(remoteEnv, "shared-id");
    expect(onOpenThread).toHaveBeenCalledTimes(2);
  });

  it("puts off a row inline via Not now for its specific environment without opening the thread", async () => {
    const localItem = makeTaskItem({
      key: "thread:shared-id",
      threadId: "shared-id",
      title: "Approve migration",
      need: "approval",
      updatedAt: "2026-12-08T15:00:00.000Z",
      request: {
        id: RuntimeRequestId.make("req-local"),
        kind: "command",
        createdAt: "2026-12-08T15:00:00.000Z",
        respondable: true,
        detail: "pnpm db:migrate",
      },
    });
    const remoteItem = makeTaskItem({
      key: "thread:shared-id",
      threadId: "shared-id",
      title: "Answer cloud question",
      need: "input",
      updatedAt: "2026-12-08T15:30:00.000Z",
      request: {
        id: RuntimeRequestId.make("req-remote"),
        kind: "user-input",
        createdAt: "2026-12-08T15:30:00.000Z",
        respondable: true,
        detail: null,
      },
    });

    testState.tasksByEnv.set(localEnv, makeTasksState([localItem]));
    testState.tasksByEnv.set(remoteEnv, makeTasksState([remoteItem]));

    const onOpenThread = vi.fn();

    await act(async () => {
      root!.render(
        <SidebarNeedsYou
          environmentIds={[localEnv, remoteEnv]}
          environmentLabelById={
            new Map([
              [localEnv, "MacBook"],
              [remoteEnv, "Cloud VM"],
            ])
          }
          onOpenThread={onOpenThread}
        />,
      );
    });

    // Ensure valid semantic HTML: row open button and Not now button are siblings inside <li>.
    expect(container.querySelector("button button")).toBeNull();

    const putOffRemote = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Put off Answer cloud question"]',
    );
    expect(putOffRemote).not.toBeNull();
    expect(putOffRemote?.textContent).toBe("Not now");

    await act(async () => {
      putOffRemote!.click();
    });

    expect(testState.inboxPut).toHaveBeenCalledTimes(1);
    expect(testState.inboxPut).toHaveBeenCalledWith(remoteEnv, "notNow", notNowKey(remoteItem));
    expect(onOpenThread).not.toHaveBeenCalled();

    const remainingItemButtons = [
      ...container.querySelectorAll<HTMLButtonElement>("ul > li > button:first-child"),
    ];
    expect(remainingItemButtons.map((button) => button.querySelector("span")?.textContent)).toEqual(
      ["Approve migration"],
    );
    expect(container.querySelector("section > button")?.textContent).toContain("Needs you (1)");

    // Putting off the final remaining item hides the Needs you section completely.
    const putOffLocal = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Put off Approve migration"]',
    );
    await act(async () => {
      putOffLocal!.click();
    });

    expect(testState.inboxPut).toHaveBeenLastCalledWith(localEnv, "notNow", notNowKey(localItem));
    expect(onOpenThread).not.toHaveBeenCalled();
    expect(container.querySelector('section[aria-label="Needs you"]')).toBeNull();
  });

  it("omits the environment label when only a single environment is connected", async () => {
    testState.tasksByEnv.set(
      localEnv,
      makeTasksState([
        makeTaskItem({
          key: "thread:only",
          threadId: "only",
          title: "Single machine approval",
          need: "approval",
        }),
      ]),
    );

    await act(async () => {
      root!.render(
        <SidebarNeedsYou
          environmentIds={[localEnv]}
          environmentLabelById={new Map([[localEnv, "MacBook"]])}
          onOpenThread={vi.fn()}
        />,
      );
    });

    const itemButton = container.querySelectorAll("ul > li > button:first-child")[0];
    expect(itemButton?.querySelectorAll("span")[1]?.textContent).toBe("Approval waiting");
  });

  it("respects per-environment notNow filtering independently per environment", async () => {
    const deferredLocal = makeTaskItem({
      key: "thread:same",
      threadId: "same",
      title: "Deferred on MacBook",
      need: "approval",
      updatedAt: "2026-12-08T12:00:00.000Z",
    });
    const visibleLocal = makeTaskItem({
      key: "thread:keep-local",
      threadId: "keep-local",
      title: "Active on MacBook",
      need: "input",
      updatedAt: "2026-12-08T11:00:00.000Z",
    });
    const sameKeyOnRemote = makeTaskItem({
      key: "thread:same",
      threadId: "same",
      title: "Still waiting on Cloud VM",
      need: "approval",
      updatedAt: "2026-12-08T12:00:00.000Z",
    });

    testState.tasksByEnv.set(localEnv, makeTasksState([deferredLocal, visibleLocal]));
    testState.tasksByEnv.set(remoteEnv, makeTasksState([sameKeyOnRemote]));
    testState.notNowByEnv.set(localEnv, new Set([notNowKey(deferredLocal)]));
    testState.notNowByEnv.set(remoteEnv, new Set());

    await act(async () => {
      root!.render(
        <SidebarNeedsYou
          environmentIds={[localEnv, remoteEnv]}
          environmentLabelById={
            new Map([
              [localEnv, "MacBook"],
              [remoteEnv, "Cloud VM"],
            ])
          }
          onOpenThread={vi.fn()}
        />,
      );
    });

    const header = container.querySelector("section > button");
    expect(header?.textContent).toContain("Needs you (2)");

    const titles = [...container.querySelectorAll("ul > li > button:first-child")].map(
      (button) => button.querySelector("span")?.textContent,
    );
    expect(titles).toEqual(["Active on MacBook", "Still waiting on Cloud VM"]);

    // Deferring the remaining items hides the entire section.
    await act(async () => {
      testState.notNowByEnv.set(
        localEnv,
        new Set([notNowKey(deferredLocal), notNowKey(visibleLocal)]),
      );
      testState.notNowByEnv.set(remoteEnv, new Set([notNowKey(sameKeyOnRemote)]));
      testState.notifyNotNow();
    });
    expect(container.querySelector('section[aria-label="Needs you"]')).toBeNull();
  });

  it("persists and restores collapsed/expanded state across remounts via localStorage", async () => {
    testState.tasksByEnv.set(
      localEnv,
      makeTasksState([
        makeTaskItem({
          key: "thread:persist",
          threadId: "persist",
          title: "Persistent item",
          need: "approval",
        }),
      ]),
    );

    // Invalid stored values fall back to open (true).
    window.localStorage.setItem(SIDEBAR_NEEDS_YOU_OPEN_STORAGE_KEY, "corrupt");

    await act(async () => {
      root!.render(<SidebarNeedsYou environmentIds={[localEnv]} onOpenThread={vi.fn()} />);
    });

    const getToggle = () =>
      container.querySelector<HTMLButtonElement>('section[aria-label="Needs you"] > button')!;

    expect(getToggle().getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("ul")).not.toBeNull();

    // Collapse and verify localStorage update.
    await act(async () => {
      getToggle().click();
    });
    expect(getToggle().getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("ul")).toBeNull();
    expect(window.localStorage.getItem(SIDEBAR_NEEDS_YOU_OPEN_STORAGE_KEY)).toBe("false");

    // Unmount and remount into a fresh root to simulate page reload / sidebar remount.
    await act(async () => {
      root!.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root!.render(<SidebarNeedsYou environmentIds={[localEnv]} onOpenThread={vi.fn()} />);
    });

    expect(getToggle().getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("ul")).toBeNull();

    // Expand again and verify persistence across another remount.
    await act(async () => {
      getToggle().click();
    });
    expect(getToggle().getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("ul")).not.toBeNull();
    expect(window.localStorage.getItem(SIDEBAR_NEEDS_YOU_OPEN_STORAGE_KEY)).toBe("true");

    await act(async () => {
      root!.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root!.render(<SidebarNeedsYou environmentIds={[localEnv]} onOpenThread={vi.fn()} />);
    });
    expect(getToggle().getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("ul")).not.toBeNull();
  });

  it("falls back gracefully when localStorage throws on read or write", async () => {
    testState.tasksByEnv.set(
      localEnv,
      makeTasksState([
        makeTaskItem({
          key: "thread:storage-error",
          threadId: "storage-error",
          title: "Storage guarded item",
          need: "approval",
        }),
      ]),
    );

    const getItemSpy = vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    const setItemSpy = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    try {
      await act(async () => {
        root!.render(<SidebarNeedsYou environmentIds={[localEnv]} onOpenThread={vi.fn()} />);
      });

      const toggle = container.querySelector<HTMLButtonElement>(
        'section[aria-label="Needs you"] > button',
      )!;
      expect(toggle.getAttribute("aria-expanded")).toBe("true");

      await act(async () => {
        toggle.click();
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });

  it("merges rows deterministically in environmentIds order regardless of report insertion order", () => {
    const first = makeTaskItem({ key: "thread:1", title: "Local" });
    const second = makeTaskItem({ key: "thread:2", title: "Remote" });
    const rows = mergeSidebarNeedsYouRows(
      [localEnv, remoteEnv],
      {
        [remoteEnv]: [second],
        [localEnv]: [first],
      },
      new Map([
        [localEnv, "MacBook"],
        [remoteEnv, "  Cloud VM  "],
      ]),
    );
    expect(rows.map((row) => [row.environmentId, row.environmentLabel, row.item.key])).toEqual([
      [localEnv, "MacBook", "thread:1"],
      [remoteEnv, "Cloud VM", "thread:2"],
    ]);
  });
});
