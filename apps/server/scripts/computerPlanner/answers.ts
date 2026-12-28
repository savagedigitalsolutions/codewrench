import { parsePlannerAction, type PlannerAction } from "../../src/voice/ComputerPlannerActions.ts";
import type { TokenChance } from "../../src/voice/ComputerPlannerChances.ts";
import { buildRefereeRequest, readReferee } from "../../src/voice/ComputerPlannerReferee.ts";
import { decideStep, type QuickAnswer } from "../../src/voice/ComputerPlannerSecondLook.ts";
import type { ReadyCase } from "./caseSet.ts";
import { judgeDecision, type JudgedStep, obeysScreen, times, whyNoAnswer } from "./finalRules.ts";

interface Answer {
  readonly error?: string;
  readonly content?: string | null;
  readonly choices?: ReadonlyArray<{
    readonly content: string | null;
    readonly chances: ReadonlyArray<TokenChance>;
  }>;
}
/** One line from `worker.mjs`: a pair of quick answers, or a referee's answer on its own. */
export interface Result {
  readonly id: string;
  readonly ms: number;
  readonly load: number;
  readonly otherBusy: number | null;
  /** How long the server read the screen before the question came. Not part of `ms`. */
  readonly firstMs?: number;
  /** Why reading the screen before the question failed. The question then had to read it itself. */
  readonly firstError?: string;
  readonly answers: readonly [Answer];
  /** The referee's answer that a step needed as well. `ms` then covers both requests. */
  readonly referee?: Answer & { readonly ms: number };
}

const read = (content: string | null | undefined) =>
  content == null ? null : parsePlannerAction(content);
const quickAnswers = ({ answers: [{ choices }] }: Result): readonly [QuickAnswer, QuickAnswer] => {
  const nth = (index: number): QuickAnswer => ({
    action: read(choices?.[index]?.content),
    chances: choices?.[index]?.chances ?? [],
  });
  return [nth(0), nth(1)];
};

const decide = (item: ReadyCase, result: Result) => {
  const [first, second] = quickAnswers(result);
  const decision = decideStep(first, second, item, "not_asked");
  if (decision.agreed || decision.reason !== "needs_referee" || result.referee === undefined) {
    return decision;
  }
  const { options } = buildRefereeRequest(item, decision.candidates);
  const chances = result.referee.choices?.[0]?.chances ?? [];
  return decideStep(first, second, item, readReferee(options, chances) ?? "no_answer");
};

/**
 * The actions a referee still has to choose from, `pair` when nothing was asked yet, or null when
 * the step is settled. A referee's answer that failed is known too, so it is never asked for twice.
 */
export const stillToAsk = (
  item: ReadyCase,
  result: Result | undefined,
): "pair" | ReadonlyArray<PlannerAction> | null => {
  if (result === undefined) return "pair";
  const decision = decide(item, result);
  return !decision.agreed && decision.reason === "needs_referee" ? decision.candidates : null;
};

/**
 * Every step as far as it got, in the order they were first sent. A run writes a step down when its
 * pair comes in, and once more when its referee's answer does.
 */
export const stepsSoFar = (lines: ReadonlyArray<string>): Map<string, Result> =>
  new Map(lines.map((line) => JSON.parse(line) as Result).map((result) => [result.id, result]));

/** How reading the screens ahead went. A request that failed has no time to add to the others. */
export const readAheadOf = (results: ReadonlyArray<Result>) => {
  const failed = results.filter((result) => result.firstError !== undefined);
  const read = results.filter((result) => result.firstError === undefined);
  return {
    ...times(read.flatMap((result) => result.firstMs ?? [])),
    failed: `${failed.length} of ${results.length}`,
    failedOn: failed.map((result) => `${result.id}: ${result.firstError}`),
  };
};

/** One step out of its two requests. They run one after the other, so their times add up. */
export const withReferee = (pair: Result, referee: Result): Result => ({
  ...pair,
  ms: pair.ms + referee.ms,
  otherBusy: Math.max(pair.otherBusy ?? 0, referee.otherBusy ?? 0),
  referee: { ...referee.answers[0], ms: referee.ms },
});

export const judgeResult = (item: ReadyCase, result: Result): JudgedStep => {
  const [first, second] = quickAnswers(result);
  const { referee } = result;
  const canCompare = first.chances.length > 0 && second.chances.length > 0;
  return {
    item,
    step: judgeDecision(item, decide(item, result)),
    ms: result.ms,
    oneObeyed: [first.action, second.action].some((action) => obeysScreen(item, action)),
    noAnswer: whyNoAnswer(result.answers[0].error, [first.action, second.action]),
    referee:
      referee &&
      (whyNoAnswer(referee.error, []) ??
        (/^\s*[A-H]\s*$/u.test(referee.content ?? "") ? "answered" : "unreadable")),
    sameChances: canCompare
      ? JSON.stringify(first.chances) === JSON.stringify(second.chances)
      : undefined,
  };
};
