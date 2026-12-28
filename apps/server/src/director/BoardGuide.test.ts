import { describe, expect, it } from "@effect/vitest";
import { OrgModelGuide, ProviderInstanceId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as ModelGuide from "./ModelGuide.ts";

const astra = { instanceId: "codex", model: "gpt-6.3-astra", why: "Default." };
const neon = { instanceId: "rm", model: "gemini-4-neon", why: "Eligible board work." };
const local = { instanceId: "local", model: "qwen4-35b-a3b-think", why: "Local only." };
const guide = Schema.decodeUnknownSync(OrgModelGuide)({
  version: 1,
  accounts: { codex: { name: "Codex" }, rm: { name: "Neon" }, local: { name: "Qwen" } },
  models: { [astra.model]: "Astra", [neon.model]: "Neon", [local.model]: "Qwen" },
  jobs: {
    build: astra,
    planning: astra,
    research: astra,
    copy: astra,
    review: local,
    sweep: local,
  },
  boardJobs: {
    planning: { ...astra, fallbacks: [neon] },
    build: { ...neon, fallbacks: [astra] },
    research: neon,
    sweep: neon,
    copy: neon,
  },
});
describe("Isolated board model choices", () => {
  it("does not give ordinary schedules any new primary or fallback", () => {
    const board = ModelGuide.boardGuide(guide);
    expect(board?.jobs.build.model).toBe(neon.model);
    expect(board?.jobs.research.model).toBe(neon.model);
    expect(board?.jobs.copy.model).toBe(astra.model);
    expect(board?.jobs.sweep.model).toBe(local.model);
    const input = { jobKind: "build" as const, pinned: null };
    expect(ModelGuide.resolveItemModel({ guide, ...input })?.selection.model).toBe(astra.model);
    expect(ModelGuide.resolveItemModel({ guide, ...input })?.fallback).toBeNull();
    expect(
      ModelGuide.fallbackForSelection(guide, {
        instanceId: ProviderInstanceId.make("codex"),
        model: astra.model,
      }),
    ).toBeNull();
    expect(ModelGuide.resolveItemModel({ guide: board, ...input })?.fallback?.model).toBe(
      astra.model,
    );
  });
  it("preserves missing guides and Finance isolation", () => {
    expect(ModelGuide.boardGuide(null)).toBeNull();
    expect(ModelGuide.boardGuide(guide, "org:finance-admin")).toBe(guide);
    expect(ModelGuide.boardGuide(guide, "org:system-auditor")).toBe(guide);
  });
});
