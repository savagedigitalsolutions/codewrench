// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  ThreadId,
  type DictationPolishInput,
  type DictationPolishResult,
} from "@t3tools/contracts";
import { applyDictatedText, type DictationSession } from "../components/workbench/dictationDraft";
import { useComposerDictationPolish } from "./useComposerDictationPolish";
import { replacePolishDraft } from "./polishDraft";
const mocks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./useDictationPolishRequest", () => ({ useDictationPolishRequest: () => mocks.request }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  mocks.request.mockReset();
});
function fixture() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  let hook: ReturnType<typeof useComposerDictationPolish> | undefined;
  let text = "Typed prefix";
  let session: DictationSession | null = null;
  const listeners = new Set<(text: string) => void>();
  const write = (next: string) => {
    text = next;
    for (const listener of listeners) listener(next);
  };
  const subscribeDraft = (listener: (text: string) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const applied = vi.fn((previous: string, next: string) => {
    if (text !== previous) return false;
    write(next);
    return true;
  });
  function Host({ thread }: { thread: string }) {
    const value = useComposerDictationPolish({
      accountId: "account",
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make(thread),
      readDraft: () => text,
      applyDraft: applied,
      onApplied: (base, next, written) => {
        if (session)
          session = { ...session, base, written, piece: base.trim() ? `\n${next}` : next };
      },
      subscribeDraft,
    });
    useLayoutEffect(() => {
      hook = value;
    });
    return null;
  }
  return {
    applied,
    get text() {
      return text;
    },
    get value() {
      if (!hook) throw new Error("Not mounted");
      return hook;
    },
    render: async (thread = "thread") => {
      await act(async () => root.render(<Host thread={thread} />));
    },
    native: async (raw: string) => {
      await act(async () => {
        const next = applyDictatedText(session, text, raw);
        hook!.record(next.session, session === null);
        session = next.session;
        if (next.prompt !== null) write(next.prompt);
      });
    },
    edit: async (next: string) => {
      await act(async () => write(next));
    },
    end: async (kind: "cancel" | "send") => {
      await act(async () => {
        hook!.clear();
        session = null;
        write(kind === "send" ? "" : "Typed prefix");
      });
    },
    close: async () => {
      await act(async () => root.unmount());
      node.remove();
    },
  };
}
function deferredRequest() {
  let resolve!: (result: DictationPolishResult) => void;
  let input!: DictationPolishInput;
  mocks.request.mockImplementation((value: DictationPolishInput) => {
    input = value;
    return new Promise<DictationPolishResult>((done) => {
      resolve = done;
    });
  });
  return async (text = "Hello.", requiresAcceptance = false) => {
    await act(async () => {
      resolve({
        text,
        revision: input.revision,
        status: "ready",
        requiresAcceptance,
        reasons: requiresAcceptance ? ["meaning"] : [],
      });
      await Promise.resolve();
    });
  };
}
it("auto-polishes only the dictated range, preserves prefix, and honors five-second cadence", async () => {
  mocks.request.mockImplementation(async (input: DictationPolishInput) => ({
    text: input.text + ".",
    revision: input.revision,
    status: "ready",
    requiresAcceptance: false,
    reasons: [],
  }));
  const f = fixture();
  try {
    await f.render();
    await f.native("hello");
    expect(f.text).toBe("Typed prefix\nhello.");
    expect(mocks.request).toHaveBeenCalledTimes(1);
    await f.native("hello world");
    expect(mocks.request).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(f.text).toBe("Typed prefix\nhello world.");
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(mocks.request).toHaveBeenCalledTimes(2);
  } finally {
    await f.close();
  }
});
it.each(["manual", "thread", "cancel", "send"] as const)(
  "invalidates late polish on %s",
  async (change) => {
    const resolve = deferredRequest();
    const f = fixture();
    try {
      await f.render();
      await f.native("hello");
      expect(mocks.request).toHaveBeenCalledTimes(1);
      if (change === "manual") await f.edit("My correction");
      else if (change === "thread") await f.render("other");
      else await f.end(change);
      const expected = f.text;
      await resolve();
      expect(f.text).toBe(expected);
      expect(f.applied).not.toHaveBeenCalled();
      expect(f.value.active).toBe(false);
    } finally {
      await f.close();
    }
  },
);
it("pending semantic changes require acceptance and undo restores raw within the same range", async () => {
  const resolve = deferredRequest();
  const f = fixture();
  try {
    await f.render();
    await f.native("hello");
    await resolve("Goodbye.", true);
    expect(f.text).toBe("Typed prefix\nhello");
    await act(async () => {
      f.value.polish.accept();
    });
    expect(f.text).toBe("Typed prefix\nGoodbye.");
    await act(async () => {
      f.value.polish.undo();
    });
    expect(f.text).toBe("Typed prefix\nhello");
  } finally {
    await f.close();
  }
});
it("rejects a range replacement when either scope or exact draft changed", () => {
  const range = {
    scope: "account/env/thread",
    base: "prefix",
    text: "hello",
    written: "prefix\nhello",
  };
  expect(replacePolishDraft(range, "other", range.written, "Hello.")).toBeNull();
  expect(replacePolishDraft(range, range.scope, "user edit", "Hello.")).toBeNull();
  expect(replacePolishDraft(null, range.scope, range.written, "Hello.")).toBeNull();
});
