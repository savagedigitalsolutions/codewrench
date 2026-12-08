// @effect-diagnostics preferSchemaOverJson:off - asserts the serialized result never contains the secret.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";

import type { CdpClient } from "./ComputerCdp.ts";
import { fillableOrigin, vaultFill } from "./vaultFill.ts";

interface Field {
  readonly found?: boolean;
  readonly password?: boolean;
  readonly editable?: boolean;
  readonly origin?: string;
}

/** A browser with one visible page whose field answers as described; the second look may differ. */
const fakeBrowser = (
  first: Field,
  second: Field = first,
  pages: ReadonlyArray<{ targetId: string; url: string }> = [
    { targetId: "t1", url: "https://accounts.example.com/login" },
  ],
) => {
  const calls: Array<{ method: string; params: Readonly<Record<string, unknown>> }> = [];
  let looks = 0;
  const answer = (field: Field, focus: boolean) => ({
    result: {
      value: {
        found: field.found ?? true,
        password: field.password ?? true,
        editable: field.editable ?? true,
        focused: focus,
        origin: field.origin ?? "https://accounts.example.com",
        visible: true,
      },
    },
  });
  const cdp: CdpClient = {
    send: (method, params = {}) =>
      Effect.sync(() => {
        calls.push({ method, params });
        switch (method) {
          case "Target.getTargets":
            return {
              targetInfos: pages.map((page) => ({ ...page, type: "page" })),
            };
          case "Target.attachToTarget":
            return { sessionId: `s-${String(params.targetId)}` };
          case "Page.getFrameTree":
            return { frameTree: { frame: { id: "f1" } } };
          case "Page.createIsolatedWorld":
            return { executionContextId: 7 };
          case "Runtime.evaluate": {
            looks += 1;
            const focus = String(params.expression).includes("if (true)");
            return answer(looks === 1 ? first : second, focus);
          }
          default:
            return {};
        }
      }),
    onEvent: () => () => {},
  };
  return { cdp, calls };
};

const secret = "hunter2-correct-horse";

const run = (
  browser: ReturnType<typeof fakeBrowser>,
  allowedOrigins: ReadonlyArray<string> = [],
  tabId?: string,
) => {
  let read = 0;
  return {
    effect: vaultFill({
      cdp: browser.cdp,
      selector: "input[type=password]",
      tabId,
      allowedOrigins,
      readValue: Effect.sync(() => {
        read += 1;
        return Redacted.make(secret);
      }),
    }),
    reads: () => read,
  };
};

const inserted = (browser: ReturnType<typeof fakeBrowser>) =>
  browser.calls.filter((call) => call.method === "Input.insertText");

describe("vaultFill", () => {
  it.effect("fills a password field through the browser and returns no value", () =>
    Effect.gen(function* () {
      const browser = fakeBrowser({});
      const attempt = run(browser, ["https://accounts.example.com"]);
      const result = yield* attempt.effect;
      expect(result).toEqual({ filled: true, origin: "https://accounts.example.com" });
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(inserted(browser)).toEqual([{ method: "Input.insertText", params: { text: secret } }]);
      // The page was read in an isolated world, never the page's own.
      expect(browser.calls.some((call) => call.method === "Page.createIsolatedWorld")).toBe(true);
      expect(attempt.reads()).toBe(1);
    }),
  );

  it.effect("refuses a field that is not a password field, before reading the value", () =>
    Effect.gen(function* () {
      const browser = fakeBrowser({ password: false });
      const attempt = run(browser);
      expect(Exit.isFailure(yield* Effect.exit(attempt.effect))).toBe(true);
      expect(attempt.reads()).toBe(0);
      expect(inserted(browser)).toEqual([]);
    }),
  );

  it.effect("refuses a site the owner did not allow, before reading the value", () =>
    Effect.gen(function* () {
      const browser = fakeBrowser({ origin: "https://evil.example.net" });
      const attempt = run(browser, ["https://accounts.example.com"]);
      expect(Exit.isFailure(yield* Effect.exit(attempt.effect))).toBe(true);
      expect(attempt.reads()).toBe(0);
    }),
  );

  it.effect("types nothing when the page changed between the checks", () =>
    Effect.gen(function* () {
      const browser = fakeBrowser({}, { origin: "https://evil.example.net" });
      const attempt = run(browser);
      expect(Exit.isFailure(yield* Effect.exit(attempt.effect))).toBe(true);
      expect(inserted(browser)).toEqual([]);
    }),
  );
});

describe("vaultFill target tab", () => {
  const twoTabs = [
    { targetId: "front", url: "https://other.example.com/" },
    { targetId: "named", url: "https://accounts.example.com/login" },
  ];

  it.effect("acts only on the named tab", () =>
    Effect.gen(function* () {
      const browser = fakeBrowser({}, {}, twoTabs);
      yield* run(browser, [], "named").effect;
      const attached = browser.calls
        .filter((call) => call.method === "Target.attachToTarget")
        .map((call) => call.params.targetId);
      expect(attached).toEqual(["named"]);
      expect(inserted(browser)).toHaveLength(1);
    }),
  );

  it.effect("fails clearly when the named tab is gone, and fills nothing", () =>
    Effect.gen(function* () {
      const browser = fakeBrowser({}, {}, twoTabs);
      const attempt = run(browser, [], "closed-tab");
      const exit = yield* Effect.exit(attempt.effect);
      expect(JSON.stringify(exit)).toContain("Tab closed-tab is not open");
      expect(attempt.reads()).toBe(0);
      expect(browser.calls.some((call) => call.method === "Target.attachToTarget")).toBe(false);
      expect(inserted(browser)).toEqual([]);
    }),
  );
});

describe("fillableOrigin", () => {
  it("needs https, or http on this machine, and an allowed site when the owner set some", () => {
    expect(fillableOrigin("https://a.example", [])).toBe(true);
    expect(fillableOrigin("http://a.example", [])).toBe(false);
    expect(fillableOrigin("http://localhost:3000", [])).toBe(true);
    expect(fillableOrigin("https://a.example", ["https://b.example"])).toBe(false);
    expect(fillableOrigin("null", [])).toBe(false);
  });
});
