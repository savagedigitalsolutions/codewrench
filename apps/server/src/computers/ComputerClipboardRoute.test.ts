import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthEnvironmentScope,
  type ComputerClipboardContent,
  type ComputerClipboardWriteInput,
  ComputerError,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/unstable/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { computerClipboardRouteLayer } from "./ComputerClipboardRoute.ts";
import { ComputerService } from "./ComputerService.ts";

class TestAuthError extends Data.TaggedError("TestAuthError")<{ readonly message: string }> {}

const OWNER = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthAccessWriteScope];
const STANDARD = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

const makeHandler = (options: {
  readonly authenticated?: boolean;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly subject?: string;
  readonly humanInControl?: boolean;
  readonly initial?: ComputerClipboardContent;
  readonly failWith?: ComputerError;
}) => {
  let state: ComputerClipboardContent = options.initial ?? { kind: "empty", hash: "" };
  const writes: Array<ComputerClipboardWriteInput> = [];
  const computers = {
    humanInControl: () => options.humanInControl ?? true,
    readClipboard: (_agentId: string, readOptions?: { readonly knownHash?: string }) => {
      if (options.failWith) return Effect.fail(options.failWith);
      if (readOptions?.knownHash && readOptions.knownHash === state.hash) {
        return Effect.succeed(null);
      }
      return Effect.succeed(state);
    },
    writeClipboard: (_agentId: string, input: ComputerClipboardWriteInput) => {
      if (options.failWith) return Effect.fail(options.failWith);
      writes.push(input);
      if (input.kind === "text") {
        state = { kind: "text", text: input.text, hash: `text:${input.text.length}` };
        return Effect.succeed({ hash: state.hash });
      }
      state = {
        kind: "image",
        mimeType: "image/png",
        imagePngBase64: input.imagePngBase64,
        hash: "image:png",
      };
      return Effect.succeed({ hash: state.hash });
    },
  } as unknown as ComputerService["Service"];

  const authLayer = Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
    authenticateHttpRequest: () =>
      options.authenticated === false
        ? Effect.fail(new TestAuthError({ message: "unauthenticated" }))
        : Effect.succeed({
            sessionId: AuthSessionId.make("session-1"),
            subject: options.subject ?? "owner",
            method: "browser-session-cookie",
            scopes: options.scopes ?? OWNER,
          }),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

  const layer = computerClipboardRouteLayer.pipe(
    Layer.provideMerge(Layer.merge(authLayer, Layer.succeed(ComputerService, computers))),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(layer, { disableLogger: true });
  disposers.push(dispose);
  return { handler, writes };
};

describe("ComputerClipboardRoute", () => {
  it("rejects unauthenticated requests with 401", async () => {
    const { handler } = makeHandler({ authenticated: false });
    const response = await handler(
      new Request("http://t3.test/api/computers/shared-browser/clipboard"),
    );
    expect(response.status).toBe(401);
  });

  it("rejects non-owner sessions with 403", async () => {
    const { handler } = makeHandler({ scopes: STANDARD, subject: "guest" });
    const response = await handler(
      new Request("http://t3.test/api/computers/shared-browser/clipboard"),
    );
    expect(response.status).toBe(403);
  });

  it("allows owner relay sessions (subject=cloud-connect:* with operate scope) when in control", async () => {
    const { handler } = makeHandler({
      scopes: STANDARD,
      subject: "cloud-connect:owner",
      humanInControl: true,
      initial: { kind: "text", text: "hello", hash: "text:5" },
    });
    const response = await handler(
      new Request("http://t3.test/api/computers/shared-browser/clipboard"),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: "text", text: "hello", hash: "text:5" });
  });

  it("rejects clipboard access when the owner has not taken control", async () => {
    const { handler } = makeHandler({ humanInControl: false });
    const getResponse = await handler(
      new Request("http://t3.test/api/computers/shared-browser/clipboard"),
    );
    expect(getResponse.status).toBe(403);

    const postResponse = await handler(
      new Request("http://t3.test/api/computers/shared-browser/clipboard", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "text", text: "hi" }),
      }),
    );
    expect(postResponse.status).toBe(403);
  });

  it("reads and writes text and PNG images and returns 304 when knownHash matches", async () => {
    const { handler, writes } = makeHandler({ humanInControl: true });

    const writeText = await handler(
      new Request("http://t3.test/api/computers/shared-browser/clipboard", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "text", text: "hello mac" }),
      }),
    );
    expect(writeText.status).toBe(200);
    expect(await writeText.json()).toEqual({ hash: "text:9" });

    const unchanged = await handler(
      new Request("http://t3.test/api/computers/shared-browser/clipboard?knownHash=text%3A9"),
    );
    expect(unchanged.status).toBe(304);

    const writeImage = await handler(
      new Request("http://t3.test/api/computers/shared-browser/clipboard", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "image", imagePngBase64: TINY_PNG_BASE64 }),
      }),
    );
    expect(writeImage.status).toBe(200);
    expect(await writeImage.json()).toEqual({ hash: "image:png" });

    const readImage = await handler(
      new Request("http://t3.test/api/computers/shared-browser/clipboard"),
    );
    expect(readImage.status).toBe(200);
    expect(await readImage.json()).toEqual({
      kind: "image",
      mimeType: "image/png",
      imagePngBase64: TINY_PNG_BASE64,
      hash: "image:png",
    });
    expect(writes).toHaveLength(2);
  });

  it("maps stopped computer errors to 409", async () => {
    const { handler } = makeHandler({
      humanInControl: true,
      failWith: new ComputerError({ reason: "not_running", message: "Start it first." }),
    });
    const response = await handler(
      new Request("http://t3.test/api/computers/shared-browser/clipboard"),
    );
    expect(response.status).toBe(409);
  });
});
