/**
 * Which of the accounts a guide already allows an agent run should start on: the one furthest
 * ahead of its weekly pace, unless it has reached the share kept for people's own threads.
 * Unattended runs only. A person's own thread, a bound thread or a pinned model never asks.
 *
 * @module AccountPacing
 */
import {
  USAGE_READING_WAIT_PREFIX,
  type OrgModelGuide,
  type ServerProvider,
} from "@t3tools/contracts";
import type { AccountMeter } from "@t3tools/shared/accountMeters";

import { directorMeter } from "./AccountPlacement.ts";
import * as ModelGuide from "./ModelGuide.ts";

const WEEK_MS = 7 * 24 * 60 * 60_000;

/**
 * How much further ahead of its pace an account must be to overtake one the guide lists before
 * it. One day is 14.3 points of a week, so this is about a full day's allowance: more than
 * rounding, a five-minute-old reading or a single run can move, so near-equal accounts never
 * trade places from one wake to the next.
 */
export const PACE_MARGIN_POINTS = 15;

type Choice = { readonly instanceId: string; readonly model: string };
type FloorMeter = Pick<AccountMeter, "usedPercent" | "lockedOut"> | undefined;

/** `reached`: agents stop here. `unread`: a floor is set and there is no fresh reading. */
export type FloorState = "clear" | "reached" | "unread";

/** The share of the week agents leave on this account, or null when the guide sets none. */
export const agentFloor = (guide: OrgModelGuide | null, instanceId: string): number | null =>
  guide?.accounts[instanceId]?.agentFloorPercent ?? null;

export function floorState(meter: FloorMeter, floor: number | null): FloorState {
  if (!floor) return "clear";
  if (meter?.lockedOut) return "reached";
  if (meter?.usedPercent == null) return "unread";
  return 100 - meter.usedPercent <= floor ? "reached" : "clear";
}

/**
 * Points of the week gone less points of the allowance used: above zero is under pace, with
 * allowance that would expire unused. Null when there is no reading to compare.
 */
export function paceHeadroom(
  meter: Pick<AccountMeter, "usedPercent" | "lockedOut" | "resetsAt"> | undefined,
  now: number,
): number | null {
  if (!meter || meter.lockedOut || meter.usedPercent === null || meter.resetsAt === null)
    return null;
  const left = Date.parse(meter.resetsAt) - now;
  if (!(left > 0 && left <= WEEK_MS)) return null;
  return (1 - left / WEEK_MS) * 100 - meter.usedPercent;
}

/**
 * Best pace first. A choice gives up its place only to one more than the margin ahead of it, so
 * the listed order holds when readings are missing or close. A choice with no reading never moves
 * ahead of one listed before it. The guide's own first choice
 * (`first`) also expresses quality: it leads until it is over its own pace.
 */
export function rankByPace<T>(
  choices: ReadonlyArray<T>,
  headroom: (choice: T) => number | null,
  first?: T,
): T[] {
  const left = choices.map((choice) => ({ choice, points: headroom(choice) }));
  const ranked: T[] = [];
  while (left.length > 0) {
    const best = Math.max(...left.map(({ points }) => points ?? -Infinity));
    const next = left.findIndex(({ choice, points }, index) =>
      points === null
        ? index === 0
        : points >= best - PACE_MARGIN_POINTS || (choice === first && points >= 0),
    );
    ranked.push(...left.splice(next, 1).map(({ choice }) => choice));
  }
  return ranked;
}

/** The floor, pace and wording of each choice, from the readings the server holds now. */
export function accountPacing(
  guide: OrgModelGuide | null,
  providers: ReadonlyArray<ServerProvider>,
  now: number,
) {
  const providerOf = (pick: Choice) => providers.find((p) => p.instanceId === pick.instanceId);
  const meterOf = (pick: Choice) => {
    const provider = providerOf(pick);
    return (provider && directorMeter(provider, now, pick.model)) ?? undefined;
  };
  const floor = (pick: Choice) => {
    const state = floorState(meterOf(pick), agentFloor(guide, pick.instanceId));
    // No reading will ever come, so waiting for one would hold the work back for good.
    return state === "unread" && ModelGuide.cannotReportUsage(providerOf(pick)) ? "clear" : state;
  };
  const headroom = (pick: Choice) => paceHeadroom(meterOf(pick), now);
  /** `note` is a reason the caller knows better, such as a hold. */
  const describe = (pick: Choice, note?: string) => {
    const meter = meterOf(pick);
    const name = ModelGuide.accountName(guide, pick.instanceId, meter?.name);
    if (note) return `${name} (${note})`;
    const state = floor(pick);
    if (state === "reached" && meter && !meter.lockedOut)
      return `${name} (${100 - (meter.usedPercent ?? 0)}% of its week left, and agents stop at ${agentFloor(guide, pick.instanceId)}%)`;
    if (meter?.lockedOut) return `${name} (locked out)`;
    if (state === "unread") return `${name} (no fresh weekly reading, so it goes last)`;
    const points = headroom(pick);
    if (points === null) return `${name} (no weekly pace reading)`;
    const gap = Math.round(Math.abs(points));
    return `${name} (${meter?.usedPercent}% used, ${gap} points ${points < 0 ? "over" : "under"} its weekly pace)`;
  };
  const readingWait = (pick: Choice) =>
    `${USAGE_READING_WAIT_PREFIX} ${ModelGuide.accountName(guide, pick.instanceId, meterOf(pick)?.name)}.`;
  return { floor, headroom, describe, readingWait };
}

/** One line for the log: the account taken and why each one listed before it was not. */
export function explainChoice<T extends Choice>(
  choices: ReadonlyArray<T>,
  chosen: T | null,
  describe: (choice: T) => string,
): string {
  const at = chosen === null ? choices.length : choices.indexOf(chosen);
  const passed = choices.slice(0, at === -1 ? choices.length : at).map(describe);
  return [
    chosen === null ? "No account chosen." : `Chose ${describe(chosen)}.`,
    ...(passed.length > 0 ? [`Passed over: ${passed.join("; ")}.`] : []),
  ].join(" ");
}
