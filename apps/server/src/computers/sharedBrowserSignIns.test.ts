// @effect-diagnostics preferSchemaOverJson:off - asserts the serialized logs and errors never contain a cookie value.
import { ComputerError, ComputerImportSignInsInput } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Schema from "effect/Schema";

import type { CdpClient } from "./ComputerCdp.ts";
import { importSignIns, MAIL_REFUSED_MESSAGE, OWNER_ONLY_MESSAGE } from "./sharedBrowserSignIns.ts";

const VALUE = "fathom-session-s3cr3t-value";
const GOOGLE_VALUE = "google-sid-s3cr3t-value";
const NOW = 1_800_000_000;

// The RPC layer decodes payloads through `Schema.toCodecJson`: the wire value is a plain string.
const decodeInput = Schema.decodeUnknownSync(Schema.toCodecJson(ComputerImportSignInsInput));

const cookie = (host: string, value = VALUE, extra: Record<string, unknown> = {}) => ({
  url: `https://${host.replace(/^\./u, "")}/`,
  name: "session",
  value,
  ...(host.startsWith(".") ? { domain: host } : {}),
  path: "/",
  secure: true,
  httpOnly: true,
  sameSite: "lax",
  expirationDate: NOW + 3600,
  ...extra,
});

/** A shared browser with the given tabs; every page has loaded and shows no sign-in form. */
const fakeBrowser = (
  pages: ReadonlyArray<{ targetId: string; url: string; title?: string }> = [],
  options: { readonly refuseBatch?: boolean; readonly signInForm?: boolean } = {},
) => {
  const calls: Array<{ method: string; params: Readonly<Record<string, unknown>> }> = [];
  const tabs = pages.map((page) => ({ title: "", ...page }));
  let opened = 0;
  const cdp: CdpClient = {
    send: (method, params = {}) =>
      Effect.suspend(() => {
        calls.push({ method, params });
        switch (method) {
          case "Storage.setCookies": {
            const cookies = params.cookies as ReadonlyArray<unknown>;
            if (options.refuseBatch === true && cookies.length > 1) {
              return Effect.fail(
                new ComputerError({
                  reason: "unreachable",
                  message: `Storage.setCookies failed: Invalid cookie ${VALUE}`,
                }),
              );
            }
            return Effect.succeed({});
          }
          case "Target.getTargets":
            return Effect.succeed({ targetInfos: tabs.map((tab) => ({ ...tab, type: "page" })) });
          case "Target.createTarget": {
            const targetId = `new-${++opened}`;
            tabs.push({ targetId, url: String(params.url), title: "Fathom" });
            return Effect.succeed({ targetId });
          }
          case "Target.attachToTarget":
            return Effect.succeed({ sessionId: `s-${String(params.targetId)}` });
          case "Runtime.evaluate":
            return Effect.succeed({
              result: {
                value: {
                  ready: "complete",
                  visible: true,
                  password: options.signInForm === true,
                  code: false,
                },
              },
            });
          default:
            return Effect.succeed({});
        }
      }),
    onEvent: () => () => {},
  };
  return { cdp, calls };
};

const captureLogs = () => {
  const lines: string[] = [];
  const logger = Logger.make(({ fiber, message }) => {
    lines.push(
      JSON.stringify({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) }),
    );
  });
  return { lines, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};

const run = (browser: ReturnType<typeof fakeBrowser>, input: unknown, isOwner = true) => {
  const { lines, layer } = captureLogs();
  let opened = 0;
  const effect = importSignIns({
    isOwner,
    request: decodeInput(input),
    nowSeconds: NOW,
    openCdp: Effect.sync(() => {
      opened += 1;
      return browser.cdp;
    }),
  }).pipe(
    Effect.exit,
    Effect.tap(() => Effect.sync(() => lines.push(`opened:${opened}`))),
    Effect.provide(layer),
  );
  return Object.assign(effect, { logs: lines });
};

const failureMessage = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "";

describe("importSignIns", () => {
  it.live("refuses a guest before the browser is touched", () => {
    const browser = fakeBrowser();
    const call = run(
      browser,
      { sites: ["fathom.ai"], includeGoogleAccount: false, cookies: [cookie("fathom.ai")] },
      false,
    );
    return Effect.gen(function* () {
      const exit = yield* call;
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failureMessage(exit)).toContain(OWNER_ONLY_MESSAGE);
      expect(browser.calls).toEqual([]);
      expect(call.logs).toContain("opened:0");
    });
  });

  it.live("brings the owner's picked site in, reloads its tab, and never logs a value", () => {
    const browser = fakeBrowser([
      { targetId: "t1", url: "https://app.fathom.ai/home", title: "Fathom" },
      { targetId: "t2", url: "https://example.com/" },
    ]);
    const call = run(browser, {
      sites: ["fathom.ai"],
      includeGoogleAccount: false,
      cookies: [cookie(".fathom.ai"), cookie("app.fathom.ai", VALUE, { name: "csrf" })],
    });
    return Effect.gen(function* () {
      const exit = yield* call;
      expect(exit).toEqual(
        Exit.succeed({
          sites: [
            {
              site: "fathom.ai",
              imported: 2,
              skipped: 0,
              page: "no_sign_in_form",
              pageTitle: "Fathom",
            },
          ],
        }),
      );
      const set = browser.calls.find((entry) => entry.method === "Storage.setCookies");
      expect(set?.params).toEqual({
        cookies: [
          {
            name: "session",
            value: VALUE,
            url: "https://fathom.ai/",
            domain: ".fathom.ai",
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "Lax",
            expires: NOW + 3600,
          },
          {
            name: "csrf",
            value: VALUE,
            url: "https://app.fathom.ai/",
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "Lax",
            expires: NOW + 3600,
          },
        ],
      });
      // Only the site's own tab reloads; nothing new opens when one is already there.
      const reloads = browser.calls.filter((entry) => entry.method === "Target.attachToTarget");
      expect(reloads.every((entry) => entry.params.targetId === "t1")).toBe(true);
      expect(browser.calls.some((entry) => entry.method === "Target.createTarget")).toBe(false);
      expect(call.logs.join("\n")).toContain("fathom.ai");
      expect(call.logs.join("\n")).not.toContain(VALUE);
    });
  });

  it.live("opens the site when no tab shows it, and says when it still asks to sign in", () => {
    const browser = fakeBrowser([], { signInForm: true });
    return Effect.gen(function* () {
      const exit = yield* run(browser, {
        sites: ["fathom.ai"],
        includeGoogleAccount: false,
        cookies: [cookie(".fathom.ai")],
      });
      expect(exit).toEqual(
        Exit.succeed({
          sites: [
            {
              site: "fathom.ai",
              imported: 1,
              skipped: 0,
              page: "sign_in_page",
              pageTitle: "Fathom",
            },
          ],
        }),
      );
      expect(browser.calls.find((entry) => entry.method === "Target.createTarget")?.params).toEqual(
        { url: "https://fathom.ai/" },
      );
    });
  });

  it.live("refuses Gmail even with the Google account ticked", () => {
    const browser = fakeBrowser();
    return Effect.gen(function* () {
      for (const input of [
        { sites: [], includeGoogleAccount: true, cookies: [cookie("mail.google.com")] },
        { sites: [], includeGoogleAccount: true, cookies: [cookie(".mail.google.com")] },
        { sites: [], includeGoogleAccount: true, cookies: [cookie("inbox.google.com")] },
      ]) {
        const exit = yield* run(browser, input);
        expect(failureMessage(exit)).toContain(MAIL_REFUSED_MESSAGE);
      }
      expect(browser.calls).toEqual([]);
    });
  });

  it.live("brings Google cookies only with the Google account's own tick", () => {
    const browser = fakeBrowser();
    const google = cookie(".google.com", GOOGLE_VALUE, { name: "SID" });
    return Effect.gen(function* () {
      const unticked = yield* run(browser, {
        sites: ["fathom.ai"],
        includeGoogleAccount: false,
        cookies: [cookie(".fathom.ai"), google],
      });
      expect(failureMessage(unticked)).toContain("not for one of the sites you picked");
      expect(failureMessage(unticked)).not.toContain(GOOGLE_VALUE);
      const asSite = yield* run(browser, {
        sites: ["google.com"],
        includeGoogleAccount: false,
        cookies: [google],
      });
      expect(failureMessage(asSite)).toContain("own tick");
      expect(browser.calls).toEqual([]);

      const ticked = yield* run(browser, {
        sites: ["fathom.ai"],
        includeGoogleAccount: true,
        cookies: [cookie(".fathom.ai"), google],
      });
      expect(Exit.isSuccess(ticked)).toBe(true);
      const written = browser.calls
        .filter((entry) => entry.method === "Storage.setCookies")
        .flatMap((entry) => entry.params.cookies as ReadonlyArray<{ value: string }>)
        .map((entry) => entry.value);
      expect(written).toEqual([VALUE, GOOGLE_VALUE]);
      // The Google account opens no tab of its own.
      expect(
        browser.calls
          .filter((entry) => entry.method === "Target.createTarget")
          .map((entry) => entry.params.url),
      ).toEqual(["https://fathom.ai/"]);
    });
  });

  it.live(
    "refuses a cookie for a site that was not picked, or whose address does not match",
    () => {
      const browser = fakeBrowser();
      return Effect.gen(function* () {
        const other = yield* run(browser, {
          sites: ["fathom.ai"],
          includeGoogleAccount: false,
          cookies: [cookie("evilfathom.ai")],
        });
        expect(failureMessage(other)).toContain("evilfathom.ai is not for one of the sites");
        const mismatched = yield* run(browser, {
          sites: ["fathom.ai"],
          includeGoogleAccount: false,
          cookies: [{ ...cookie(".fathom.ai"), url: "https://example.com/" }],
        });
        expect(Exit.isFailure(mismatched)).toBe(true);
        expect(browser.calls).toEqual([]);
      });
    },
  );

  it.live(
    "writes one at a time when the batch is refused, skips expired cookies, and leaks no value",
    () => {
      const browser = fakeBrowser([], { refuseBatch: true });
      const call = run(browser, {
        sites: ["fathom.ai"],
        includeGoogleAccount: false,
        cookies: [
          cookie(".fathom.ai"),
          cookie("fathom.ai", VALUE, { name: "b" }),
          cookie("fathom.ai", VALUE, { name: "old", expirationDate: NOW - 1 }),
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* call;
        expect(Exit.isSuccess(exit) && JSON.stringify(exit.value)).toContain(
          '"imported":2,"skipped":1',
        );
        expect(call.logs.join("\n")).not.toContain(VALUE);
      });
    },
  );
});
