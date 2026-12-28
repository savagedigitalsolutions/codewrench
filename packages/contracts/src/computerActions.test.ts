import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ComputerAction, ComputerActionResult } from "./computerActions.ts";
import { ServerSettings } from "./settings.ts";

const decodeAction = Schema.decodeUnknownSync(ComputerAction);
const decodeResult = Schema.decodeUnknownSync(ComputerActionResult);
const decodeServerSettings = Schema.decodeSync(ServerSettings);

describe("ComputerAction", () => {
  it("decodes the actions an agent sends", () => {
    expect(decodeAction({ _tag: "left_click", at: { x: 10, y: 20 } })).toEqual({
      _tag: "left_click",
      at: { x: 10, y: 20 },
    });
    expect(decodeAction({ _tag: "key", combo: "ctrl+l" })._tag).toBe("key");
    expect(decodeAction({ _tag: "screenshot" })._tag).toBe("screenshot");
  });

  it("refuses coordinates off any screen and unknown actions", () => {
    expect(() => decodeAction({ _tag: "left_click", at: { x: -1, y: 0 } })).toThrow();
    expect(() =>
      decodeAction({ _tag: "scroll", at: { x: 0, y: 0 }, direction: "up", amount: 0 }),
    ).toThrow();
    expect(() => decodeAction({ _tag: "run_shell", command: "rm -rf /" })).toThrow();
  });

  it("names why an action was refused", () => {
    const refused = decodeResult({
      _tag: "refused",
      reason: "human_in_control",
      message: "Owner has control of this computer.",
    });
    expect(refused._tag).toBe("refused");
    const untouched = { ...refused, nothingDone: true };
    expect(decodeResult(untouched)).toEqual(untouched);
    expect(() => decodeResult({ ...refused, nothingDone: false })).toThrow();
    const maybe = { ...refused, uncertain: true };
    expect(decodeResult(maybe)).toEqual(maybe);
    expect(() => decodeResult({ ...refused, uncertain: false })).toThrow();
  });
});

describe("director2 settings", () => {
  it("ship off, except calls with the Director, which need no setting up", () => {
    expect(decodeServerSettings({}).director2).toEqual({
      enabled: false,
      shadow: false,
      computers: false,
      sharedBrowser: false,
      hostControlMac: false,
      hostControlWindows: false,
      voiceComputer: false,
      voiceDirectorCall: true,
      voiceDirectorConversation: true,
      voiceDirectorNaturalVoice: true,
      voiceDirectorHandsFree: true,
      voiceDirectorRing: true,
      voiceDirectorMemory: true,
      voiceDirectorBusinessFacts: true,
      voiceDirectorReportsBack: true,
      scoutThreads: false,
      scoutLeads: false,
      scoutHealth: false,
      scoutGoals: false,
      scoutDryRun: true,
      sessionSweep: { mode: "dry_run" },
      accountRebalance: true,
      stopSecondRead: true,
    });
  });

  it("leave planning with Claude off until somebody turns it on", () => {
    expect(decodeServerSettings({}).director2.voiceComputerPlanner).toBeUndefined();
    const on = decodeServerSettings({ director2: { voiceComputerPlanner: true } }).director2;
    expect(on).toMatchObject({ voiceComputerPlanner: true, voiceComputer: false });
  });
});
