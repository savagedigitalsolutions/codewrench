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
import { polishModeStorageKey } from "./useDictationPolish";
import { replacePolishDraft } from "./polishDraft";
const mocks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./useDictationPolishRequest", () => ({ useDictationPolishRequest: () => mocks.request }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  mocks.request.mockReset();
});
function fixture(mode?: "cleanup" | "polished") {
  if (mode) localStorage.setItem(polishModeStorageKey("account", "env"), mode);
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
    native: async (raw: string, final = true) => {
      await act(async () => {
        const next = applyDictatedText(session, text, raw);
        hook!.record(next.session, final);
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
it("keeps the speaker's exact wording by default, including after Stop", async () => {
  mocks.request.mockImplementation(async (input: DictationPolishInput) => ({
    text: "Rewrite this.",
    revision: input.revision,
    status: "ready",
    requiresAcceptance: false,
    reasons: [],
  }));
  const f = fixture();
  try {
    await f.render();
    await f.native("keep these words", false);
    await f.native("keep these words as spoken", true);
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(f.text).toBe("Typed prefix\nkeep these words as spoken");
    expect(mocks.request).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
it.each(["cleanup", "polished"] as const)(
  "defers opted-in %s until Stop, even for an unchanged final",
  async (mode) => {
    mocks.request.mockImplementation(async (input: DictationPolishInput) => ({
      text: input.text + ".",
      revision: input.revision,
      status: "ready",
      requiresAcceptance: false,
      reasons: [],
    }));
    const f = fixture(mode);
    try {
      await f.render();
      await f.native("hello", false);
      await act(async () => vi.advanceTimersByTimeAsync(6000));
      await f.native("hello world", false);
      await act(async () => vi.advanceTimersByTimeAsync(6000));
      expect(f.text).toBe("Typed prefix\nhello world");
      expect(mocks.request).not.toHaveBeenCalled();
      await f.native("hello world");
      await act(async () => vi.advanceTimersByTimeAsync(10000));
      expect(mocks.request).toHaveBeenCalledTimes(1);
      expect(f.text).toBe("Typed prefix\nhello world.");
    } finally {
      await f.close();
    }
  },
);
it.each(["manual", "thread", "cancel", "send"] as const)(
  "invalidates late polish on %s",
  async (change) => {
    const resolve = deferredRequest();
    const f = fixture("cleanup");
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
  const f = fixture("cleanup");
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
