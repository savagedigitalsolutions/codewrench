import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { RoutingCapabilityProfiles } from "./routingCapabilities.ts";

const decodeProfiles = Schema.decodeUnknownSync(RoutingCapabilityProfiles);

const evidence = {
  instanceId: "local",
  model: "custom",
  provenance: { source: "operator", reference: "reviewed fixtures" },
  verifiedAt: "2026-10-22T00:00:00Z",
  taskClasses: { editing: 2 },
  tools: ["edit"],
  attachments: [],
  contextTokens: 32_000,
  efforts: ["high"],
};
describe("explicit routing capabilities", () => {
  it("accepts sparse task-class evidence and empty default profiles", () => {
    expect(decodeProfiles({})).toEqual({});
    expect(decodeProfiles({ custom: evidence })).toEqual({
      custom: evidence,
    });
  });
  it.each([
    { provenance: undefined },
    { contextTokens: -1 },
    { contextTokens: 1.5 },
    { taskClasses: { editing: 4 } },
    { tools: Array(101).fill("edit") },
  ])("rejects malformed explicit evidence %j", (patch) => {
    expect(() => decodeProfiles({ custom: { ...evidence, ...patch } })).toThrow();
  });
});
