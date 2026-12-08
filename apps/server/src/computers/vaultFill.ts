/**
 * `vault_fill`: puts a saved password into a password field in the agent's own Chromium without
 * the value ever reaching the model.
 *
 * - The page is inspected in an isolated JavaScript world, so a hostile page cannot fake the
 *   field's type or its own origin by patching globals.
 * - Only an `<input type=password>` in the top frame, on https (or localhost), and on one of the
 *   sites the owner allowed for the secret, if the owner limited it.
 * - The value is read only after those checks (which is when the use is logged), and goes in
 *   through `Input.insertText`, the browser's own typing path. Nothing about it is returned.
 *
 * @module vaultFill
 */
import { ComputerError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type { CdpClient } from "./ComputerCdp.ts";

const fail = (message: string) => new ComputerError({ reason: "invalid_request", message });

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const PageTargets = Schema.Struct({
  targetInfos: Schema.Array(
    Schema.Struct({ targetId: Schema.String, type: Schema.String, url: Schema.String }),
  ),
});
const decodeTargets = Schema.decodeUnknownOption(PageTargets);
const Attached = Schema.Struct({ sessionId: Schema.String });
const decodeAttached = Schema.decodeUnknownOption(Attached);
const FrameTree = Schema.Struct({
  frameTree: Schema.Struct({ frame: Schema.Struct({ id: Schema.String }) }),
});
const decodeFrameTree = Schema.decodeUnknownOption(FrameTree);
const IsolatedWorld = Schema.Struct({ executionContextId: Schema.Number });
const decodeWorld = Schema.decodeUnknownOption(IsolatedWorld);
const FieldCheck = Schema.Struct({
  found: Schema.Boolean,
  password: Schema.Boolean,
  editable: Schema.Boolean,
  focused: Schema.Boolean,
  origin: Schema.String,
  visible: Schema.Boolean,
});
type FieldCheck = typeof FieldCheck.Type;
const EvaluateResult = Schema.Struct({
  result: Schema.Struct({ value: Schema.optional(FieldCheck) }),
});
const decodeEvaluate = Schema.decodeUnknownOption(EvaluateResult);

/** The page origin a password may go to: https anywhere, http only on this machine. */
export const fillableOrigin = (origin: string, allowedOrigins: ReadonlyArray<string>): boolean => {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) return false;
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return false;
  return allowedOrigins.length === 0 || allowedOrigins.includes(origin);
};

/**
 * Finds the field and reports what it is; with `focus`, also focuses it. Runs in the isolated
 * world, whose `document` is the page's but whose globals the page cannot touch.
 */
const fieldScript = (selector: string, focus: boolean) => `(() => {
  const element = document.querySelector(${encodeJson(selector)});
  const base = { origin: location.origin, visible: document.visibilityState === "visible" };
  if (!(element instanceof HTMLInputElement)) {
    return { ...base, found: element !== null, password: false, editable: false, focused: false };
  }
  if (${focus ? "true" : "false"}) element.focus();
  return {
    ...base,
    found: true,
    password: element.type === "password",
    editable: !element.disabled && !element.readOnly,
    focused: document.activeElement === element,
  };
})()`;

const checkField = (
  cdp: CdpClient,
  sessionId: string,
  contextId: number,
  selector: string,
  focus: boolean,
) =>
  cdp
    .send(
      "Runtime.evaluate",
      { expression: fieldScript(selector, focus), contextId, returnByValue: true },
      sessionId,
    )
    .pipe(
      Effect.flatMap((raw) => {
        const decoded = decodeEvaluate(raw);
        return decoded._tag === "Some" && decoded.value.result.value !== undefined
          ? Effect.succeed(decoded.value.result.value)
          : Effect.fail(fail("The page did not answer. Take a screenshot and try again."));
      }),
    );

interface PageWorld {
  readonly sessionId: string;
  readonly contextId: number;
  readonly field: FieldCheck;
}

/** The visible page tab, attached, with an isolated world, and what the selector points at there. */
const findPage = (cdp: CdpClient, selector: string, tabId: string | undefined) =>
  Effect.gen(function* () {
    const targets = decodeTargets(yield* cdp.send("Target.getTargets"));
    const open = targets._tag === "Some" ? targets.value.targetInfos : [];
    // A named tab is the only one used: never whichever tab happens to be in front.
    if (tabId !== undefined) {
      const named = open.find((target) => target.type === "page" && target.targetId === tabId);
      if (named === undefined) {
        return yield* fail(
          `Tab ${tabId} is not open on your computer. It may have been closed; open the page again and use its new tab id.`,
        );
      }
      if (!/^https?:/u.test(named.url)) {
        return yield* fail(`Tab ${tabId} is not a web page.`);
      }
    }
    const pages = open.filter(
      (target) =>
        target.type === "page" &&
        /^https?:/u.test(target.url) &&
        (tabId === undefined || target.targetId === tabId),
    );
    if (pages.length === 0) return yield* fail("No web page is open in your computer's browser.");
    let fallback: PageWorld | undefined;
    for (const page of pages) {
      const attached = decodeAttached(
        yield* cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true }),
      );
      if (attached._tag === "None") continue;
      const sessionId = attached.value.sessionId;
      const tree = decodeFrameTree(yield* cdp.send("Page.getFrameTree", {}, sessionId));
      if (tree._tag === "None") continue;
      const world = decodeWorld(
        yield* cdp.send(
          "Page.createIsolatedWorld",
          { frameId: tree.value.frameTree.frame.id, worldName: "codewrench-vault-fill" },
          sessionId,
        ),
      );
      if (world._tag === "None") continue;
      const contextId = world.value.executionContextId;
      const field = yield* checkField(cdp, sessionId, contextId, selector, false);
      const candidate = { sessionId, contextId, field };
      if (field.visible) return candidate;
      fallback ??= candidate;
    }
    if (fallback === undefined)
      return yield* fail("Could not read the page in your computer's browser.");
    return fallback;
  });

export const vaultFill = Effect.fn("computers.vaultFill")(function* <E>(input: {
  readonly cdp: CdpClient;
  readonly selector: string;
  /** The tab to fill, as named by the agent or its sign-in request. Absent: the visible web page. */
  readonly tabId?: string | undefined;
  /** The sites the owner allowed for this secret; empty when not limited. Checked before reading the value. */
  readonly allowedOrigins: ReadonlyArray<string>;
  /** Reads the value. Called only after every check passed; reading it logs the use. */
  readonly readValue: Effect.Effect<Redacted.Redacted<string>, E>;
}) {
  const { cdp, selector } = input;
  const page = yield* findPage(cdp, selector, input.tabId);
  const { field } = page;
  if (!field.found) return yield* fail(`Nothing on the page matches ${selector}.`);
  if (!field.password) {
    return yield* fail("vault_fill only fills password fields (input type=password).");
  }
  if (!field.editable) return yield* fail("That password field is disabled or read-only.");
  if (!fillableOrigin(field.origin, input.allowedOrigins)) {
    return yield* fail(
      `A saved password cannot be filled on ${field.origin}: it needs https and, if the owner limited this secret to sites, one of those sites.`,
    );
  }
  const value = yield* input.readValue;
  // Focus and check again in one step, right before typing: the page must still be the same
  // site with the same password field in front.
  const focused = yield* checkField(cdp, page.sessionId, page.contextId, selector, true);
  if (!focused.focused || !focused.password || focused.origin !== field.origin) {
    return yield* fail(
      "The page changed before the password went in. Take a screenshot and try again.",
    );
  }
  yield* cdp.send("Input.insertText", { text: Redacted.value(value) }, page.sessionId);
  return { filled: true, origin: field.origin };
});
