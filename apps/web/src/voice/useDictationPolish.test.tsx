// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ThreadId, type DictationPolishResult } from "@t3tools/contracts";
import { polishModeStorageKey, readPolishMode, useDictationPolish } from "./useDictationPolish";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});
function fixture(request: Parameters<typeof useDictationPolish>[0]["request"]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(polishModeStorageKey("account", "environment"), "cleanup");
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const onText = vi.fn();
  let hook: ReturnType<typeof useDictationPolish> | undefined;
  function Host({ sessionId, accountId }: { sessionId: string; accountId: string }) {
    const value = useDictationPolish({
      accountId,
      environmentId: "environment",
      threadId: ThreadId.make("thread"),
      sessionId,
      raw: "send five reports",
      revision: 0,
      request,
      onText,
    });
    useLayoutEffect(() => {
      hook = value;
    });
    return null;
  }
  return {
    onText,
    get value() {
      if (!hook) throw new Error("Not mounted");
      return hook;
    },
    render: async (sessionId = "one", accountId = "account") => {
      await act(async () => root.render(<Host sessionId={sessionId} accountId={accountId} />));
    },
    close: async () => {
      await act(async () => root.unmount());
      node.remove();
    },
  };
}
const suggestion: DictationPolishResult = {
  text: "Send ten reports.",
  revision: 0,
  status: "ready",
  requiresAcceptance: true,
  reasons: ["meaning"],
};
it("does not overwrite the composer at mount; requires acceptance and keeps raw for undo", async () => {
  const f = fixture(async () => suggestion);
  try {
    await f.render();
    expect(f.onText).not.toHaveBeenCalled();
    expect(f.value.snapshot?.mode).toBe("cleanup");
    await act(async () => {
      await f.value.polish();
    });
    expect(f.onText).not.toHaveBeenCalled();
    expect(f.value.snapshot?.suggestion).toBe(suggestion.text);
    await act(async () => {
      f.value.accept();
    });
    expect(f.onText).toHaveBeenLastCalledWith(suggestion.text);
    expect(f.value.snapshot?.raw).toBe("send five reports");
    await act(async () => {
      f.value.undo();
    });
    expect(f.onText).toHaveBeenLastCalledWith("send five reports");
  } finally {
    await f.close();
  }
});
it.each(["manual", "session"] as const)(
  "ignores late suggestions after %s change",
  async (change) => {
    let resolve!: (value: DictationPolishResult) => void;
    const f = fixture(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    try {
      await f.render();
      let pending: Promise<boolean> | undefined;
      await act(async () => {
        pending = f.value.polish();
      });
      if (change === "manual")
        await act(async () => {
          f.value.manualEdit("my edit");
        });
      else await f.render("two");
      await act(async () => {
        resolve(suggestion);
        await pending;
      });
      expect(f.value.snapshot?.suggestion).toBeNull();
      expect(f.onText).not.toHaveBeenCalledWith(suggestion.text);
    } finally {
      await f.close();
    }
  },
);
it("remembers mode per account/environment and keeps unknown or inaccessible preferences verbatim", async () => {
  const f = fixture(async () => suggestion);
  try {
    await f.render();
    await act(async () => {
      f.value.setMode("polished");
    });
    await f.render("two", "another-account");
    expect(f.value.snapshot?.mode).toBe("verbatim");
    await f.render("three", "account");
    expect(f.value.snapshot?.mode).toBe("polished");
    expect(polishModeStorageKey("a:b", "c")).not.toBe(polishModeStorageKey("a", "b:c"));
    expect(readPolishMode({ getItem: () => "unknown" }, "key")).toBe("verbatim");
    expect(
      readPolishMode(
        {
          getItem: () => {
            throw new Error("denied");
          },
        },
        "key",
      ),
    ).toBe("verbatim");
  } finally {
    await f.close();
  }
});
