// @effect-diagnostics preferSchemaOverJson:off - asserts serialized results never contain a cookie value.
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ComputerImportSignInsInput } from "./computers.ts";

const codec = Schema.toCodecJson(ComputerImportSignInsInput);
const decode = Schema.decodeUnknownExit(codec);
const VALUE = "cookie-wire-needle-42";

const wire = (value: string) => ({
  sites: ["fathom.ai"],
  includeGoogleAccount: false,
  cookies: [
    {
      url: "https://fathom.ai/",
      name: "session",
      value,
      domain: ".fathom.ai",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
    },
  ],
});

describe("sign-in cookie payloads", () => {
  it("arrive as Redacted values that print as redacted", () => {
    const decoded = decode(wire(VALUE));
    expect(Exit.isSuccess(decoded)).toBe(true);
    if (!Exit.isSuccess(decoded)) return;
    const [cookie] = decoded.value.cookies;
    expect(cookie !== undefined && Redacted.value(cookie.value)).toBe(VALUE);
    expect(JSON.stringify(decoded.value)).not.toContain(VALUE);
    expect(String(cookie?.value)).not.toContain(VALUE);
  });

  it("refuse a malformed value without repeating it in the error", () => {
    const decoded = decode(wire(`${VALUE}${"a".repeat(9000)}`));
    expect(Exit.isFailure(decoded)).toBe(true);
    expect(`${String(decoded)}${JSON.stringify(decoded)}`).not.toContain(VALUE);
  });
});
