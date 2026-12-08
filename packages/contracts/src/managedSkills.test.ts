import { describe, expect, it } from "vite-plus/test";

import {
  countManagedSkillBlocks,
  managedSkillBlock,
  type ManagedSkillLoad,
} from "./managedSkills.ts";

const skill = (instructions: string): ManagedSkillLoad =>
  ({
    id: "go",
    revision: "a".repeat(64),
    stage: "implement",
    instructions,
    utf8Bytes: instructions.length,
    tokenCount: null,
    permissions: [],
  }) as unknown as ManagedSkillLoad;

const LIBRARY =
  'Use the "go" skill for this task. Read skills/go/SKILL.md in full before starting and follow it.';

describe("managedSkillBlock", () => {
  it("keeps 'read in full and follow it' for a skill the person named", () => {
    expect(managedSkillBlock(skill(LIBRARY))).toContain("in full before starting and follow it.");
    expect(managedSkillBlock(skill(LIBRARY), { picked: false })).toContain(
      "in full before starting and follow it.",
    );
  });
  it("offers a skill Auto picked: follow it if it applies, otherwise skip it", () => {
    const block = managedSkillBlock(skill(LIBRARY), { picked: true });
    expect(block).toContain(
      "Read skills/go/SKILL.md and follow it if it applies to this task; otherwise skip it.",
    );
    expect(block).not.toContain("in full before starting");
    expect(countManagedSkillBlocks(block)).toBe(1);
  });
  it("adds the same guidance to picked instructions in another shape", () => {
    const block = managedSkillBlock(skill("Do the steps below."), { picked: true });
    expect(block).toContain(
      "follow it if it applies to this task; otherwise skip it.\nDo the steps below.",
    );
  });
});
