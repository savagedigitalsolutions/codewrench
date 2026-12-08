import fixtures from "../../../../native/host-control-protocol/fixtures.json" with { type: "json" };
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { createHelperLineParser, HelperRequest, parseHelperLine } from "./helperProtocol.ts";

describe("host control helper protocol", () => {
  it("decodes every request in the shared fixtures", () => {
    const decode = Schema.decodeUnknownSync(HelperRequest);
    for (const { id: _id, ...request } of fixtures.requests) {
      expect(() => decode(request), JSON.stringify(request)).not.toThrow();
    }
  });

  it("parses every helper line in the shared fixtures", () => {
    for (const line of fixtures.lines) {
      expect(parseHelperLine(JSON.stringify(line)), JSON.stringify(line)).not.toBeNull();
    }
  });

  it("drops lines that are not part of the protocol", () => {
    expect(parseHelperLine("")).toBeNull();
    expect(parseHelperLine("not json")).toBeNull();
    expect(
      parseHelperLine(JSON.stringify({ event: "input", input: { kind: "teleport" } })),
    ).toBeNull();
    expect(parseHelperLine(JSON.stringify({ id: 1, ok: "yes" }))).toBeNull();
  });

  it("joins a line split across chunks", () => {
    const parse = createHelperLineParser();
    expect(parse('{"event":"ready","proto')).toEqual([]);
    expect(parse('col":1,"os":"mac"}\n{"id":2,"ok":true,"result":{}}\n')).toEqual([
      { event: "ready", protocol: 1, os: "mac" },
      { id: 2, ok: true, result: {} },
    ]);
  });
});
