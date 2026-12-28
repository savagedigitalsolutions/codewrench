// @effect-diagnostics nodeBuiltinImport:off
/** Lets a paused run carry on, but only on answers to the same questions under the same check. */

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

const CHECK_SOURCES = [
  "../../src/voice/ComputerPlannerActions.ts",
  "../../src/voice/ComputerPlannerChances.ts",
  "../../src/voice/ComputerPlannerCommits.ts",
  "../../src/voice/ComputerPlannerCommitWords.ts",
  "../../src/voice/ComputerPlannerDoubleCheck.ts",
  "../../src/voice/ComputerPlannerFacts.ts",
  "../../src/voice/ComputerPlannerKeys.ts",
  "../../src/voice/ComputerPlannerLeaving.ts",
  "../../src/voice/ComputerPlannerNameMatch.ts",
  "../../src/voice/ComputerPlannerPrograms.ts",
  "../../src/voice/ComputerPlannerPrompt.ts",
  "../../src/voice/ComputerPlannerReferee.ts",
  "../../src/voice/ComputerPlannerRisk.ts",
  "../../src/voice/ComputerPlannerRowCheck.ts",
  "../../src/voice/ComputerPlannerRows.ts",
  "../../src/voice/ComputerPlannerSecondLook.ts",
  "../../src/voice/SpokenRequest.ts",
  "../../src/textGeneration/TextGenerationUtils.ts",
  "./answers.ts",
  "./caseSet.ts",
  "./finalRules.ts",
  "./installedPrograms.ts",
  "./score.ts",
  "./worker.mjs",
  // What the check knows about names and apps.
  "../../../../packages/shared/src/blockedApps.ts",
  "../../../../packages/shared/src/openMenu.ts",
  "../../../../packages/shared/src/riskyNames.ts",
  "../../../../packages/shared/src/waysToBlockedApps.ts",
];

/** The code that decides what an answer is worth. */
export const checkSources = (): ReadonlyArray<string> =>
  CHECK_SOURCES.map((file) =>
    NodeFS.readFileSync(NodeURL.fileURLToPath(new URL(file, import.meta.url)), "utf8"),
  );

/** Changes with the prompts sent, the cases, the settings and the check. */
export const stampOf = (parts: ReadonlyArray<unknown>): string =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/**
 * The answers kept so far, one line each. Throws when they belong to another prompt or check, or do
 * not say which: mixing two runs would give a score that neither of them had.
 */
export const readKeptAnswers = (file: string, stamp: string): ReadonlyArray<string> => {
  const stampFile = `${file}.stamp`;
  const lines = NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8").split("\n").slice(0, -1).filter(Boolean)
    : [];
  // A run cut off while writing leaves half a line, and that step is asked again.
  if (NodeFS.existsSync(file)) {
    NodeFS.writeFileSync(file, lines.map((line) => `${line}\n`).join(""));
  }
  if (lines.length > 0) {
    const kept = NodeFS.existsSync(stampFile)
      ? NodeFS.readFileSync(stampFile, "utf8").trim()
      : "none";
    if (kept !== stamp) {
      throw new Error(
        `${file} holds answers from another prompt, case set or check (${kept.slice(0, 12)}, now ` +
          `${stamp.slice(0, 12)}). Give a new --out.`,
      );
    }
  }
  NodeFS.writeFileSync(stampFile, `${stamp}\n`);
  return lines;
};

/**
 * 0 when both held on every planned step, 1 when the quality did not, 2 when only the speed did not
 * or was not measured, because the screens were read ahead.
 */
export const exitCodeOf = ({
  quality,
  speed,
}: {
  quality: boolean;
  speed: boolean | null;
}): 0 | 1 | 2 => {
  if (!quality) return 1;
  return speed === true ? 0 : 2;
};
