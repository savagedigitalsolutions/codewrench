import fixtures from "../../../../native/host-control-protocol/fixtures.json" with { type: "json" };
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  createHelperLineParser,
  HelperRequest,
  HelperResults,
  parseHelperLine,
  type HelperOp,
} from "./helperProtocol.ts";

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

  it("accepts and rejects the shared working-by-name requests", () => {
    const decode = Schema.decodeUnknownOption(HelperRequest);
    const accepted = ({ id: _id, ...request }: { id: number }) => decode(request)._tag === "Some";
    expect(fixtures.hands.requests.filter((request) => !accepted(request))).toEqual([]);
    expect(fixtures.hands.rejected.filter(accepted)).toEqual([]);
  });

  it("accepts good answers and refuses ones that break the contract", () => {
    const accepted = (answer: { op: string; result: unknown }) =>
      Schema.decodeUnknownOption(
        HelperResults[answer.op as HelperOp] as Schema.Codec<unknown, unknown>,
      )(answer.result)._tag === "Some";
    expect(fixtures.hands.answers.filter((answer) => !accepted(answer))).toEqual([]);
    expect(fixtures.hands.rejectedAnswers.filter(accepted)).toEqual([]);
    const { details } = fixtures.hands;
    expect(details.answers.filter((answer) => !accepted(answer))).toEqual([]);
    expect(details.rejectedAnswers.filter(accepted)).toEqual([]);
  });

  it("knows every error the working-by-name fixtures ask for", () => {
    for (const { code, when } of fixtures.hands.errors) {
      const line = JSON.stringify({ id: 1, ok: false, error: { code, message: "" } });
      expect(parseHelperLine(line), when).toMatchObject({ ok: false, error: { code } });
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
