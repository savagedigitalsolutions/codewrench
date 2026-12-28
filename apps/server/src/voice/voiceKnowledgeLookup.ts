import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import type { KnowledgeBaseServiceShape } from "../knowledge/KnowledgeBaseService.ts";
import {
  containsWrittenSecret,
  contentWords,
  overlap,
  withoutSecretLines,
} from "./voiceMemoryText.ts";

/** Folders the voice may search. A folder that is not listed is never opened, a new one included. */
const FOLDERS = ["wiki", "playbooks", "02-workflows", "agent-state"] as const;
const SEARCH_TIMEOUT = "1800 millis";

const PRIVATE_NAME =
  /(?:^|[^a-z])(?:financ\w*|secrets?|credentials?|creds|passwords?|passwd|tokens?|api-?keys?|private-?keys?|vault|env|tax(?:es)?|irs|bank(?:s|ing)?|payroll|debts?|loans?|mortgage|budget|net-?worth|brokerage|household)(?:[^a-z]|$)/i;
const PEOPLE =
  "(?:crew|staff|team|employees?|editors?|contractors?|freelancers?|photographers?|videographers?|shooters?|assistants?)";
/** Sign-ins and what people are paid, as whole words: "keyword" and "payment page" are neither. */
const ACCESS_OR_PAY = new RegExp(
  `(?:^|[^a-z])(?:keys?|access|ssh|log[-_ ]?ins?|sign[-_ ]?ins?|pay|payouts?|paychecks?|paystubs?|salar(?:y|ies)|wages?|compensation|${PEOPLE}[-_ ](?:day[-_ ])?(?:rates?|fees?))(?:[^a-z]|$)`,
  "i",
);
const isPrivateName = (name: string) => {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1-$2");
  return PRIVATE_NAME.test(name) || PRIVATE_NAME.test(words) || ACCESS_OR_PAY.test(words);
};
/** True for a path that must never be searched, read or named by voice. */
export const isPrivatePath = (path: string): boolean =>
  path.split(/[\\/]/).some((part) => part.startsWith(".") || isPrivateName(part));

const FINANCE_TERMS: ReadonlyArray<RegExp> = [
  /\b(?:checking|savings|bank) accounts?\b/i,
  /\b(?:account|routing) (?:number|ending|balance)\b/i,
  /\b(?:net worth|household (?:budget|income|money|finances?))\b/i,
  /\b(?:tax return|taxable income|owed to the irs|irs (?:notice|payment|balance)|form 1040|form 1099|1099-\w+)\b/i,
  /\b(?:credit card (?:debt|balance)|minimum payment|balance transfer|card balance)\b/i,
  /\b(?:mortgage|student loan|car loan|personal loan|line of credit)\b/i,
  /\b(?:bank|card|credit card) (?:statements?|feeds?|exports?|transactions?)\b/i,
  /\b(?:debt payoff|debt payments?|payment list|cash on hand|available cash|cash (?:balance|position))\b/i,
  /\b(?:payroll run|pay ?stubs?|take-home pay|gross pay)\b/i,
  new RegExp(
    `\\b${PEOPLE}(?:'s|')? (?:pay|pay ?rates?|day rates?|wages?|salar(?:y|ies)|payouts?)\\b`,
    "i",
  ),
];
const FINANCE_FRONT = /^---\n[\s\S]{0,1500}?\bfinance(?:s|-admin)?\b[\s\S]{0,1500}?\n---/i;

/**
 * Money and credential pages stay off voice whatever folder they sit in. One passing mention is an
 * ordinary page; two different household-money terms make it a finance page.
 */
export const isPrivateContent = (content: string): boolean =>
  containsWrittenSecret(content) ||
  FINANCE_FRONT.test(content) ||
  FINANCE_TERMS.filter((term) => term.test(content)).length >= 2;

/** One message, not a whole page: a single household-money term is what it is about. */
export const isPrivateMessage = (text: string): boolean =>
  isPrivateContent(text) || FINANCE_TERMS.some((term) => term.test(text));

/** Narrower than the page check, so "how do clients pay" is still a fair question. */
const PRIVATE_QUESTION = new RegExp(
  `\\b(?:ssh|log-?ins?|salar(?:y|ies)|wages?|${PEOPLE}(?:-s)?-(?:day-)?(?:pay|rates?|payouts?)|pay-(?:the-|our-|my-)?${PEOPLE})\\b`,
  "i",
);
/** The question itself asks for something that stays off voice. */
export const asksForPrivate = (topic: string): boolean => {
  const words = topic.replace(/['’]/g, "-").replaceAll(" ", "-");
  return PRIVATE_NAME.test(words) || PRIVATE_QUESTION.test(words);
};

export interface KnowledgePage {
  readonly title: string;
  readonly path: string;
  readonly updatedAt: number;
  /** The part of the page nearest the question, bounded. */
  readonly text: string;
}

const PASSAGE_CHARS = 2_500;
/** The section with the most of the asked words, plus what follows it. */
const bestPassage = (content: string, topic: string, max = PASSAGE_CHARS): string => {
  const body = content.replace(/^---\n[\s\S]*?\n---\n/, "");
  const wanted = contentWords(topic);
  const blocks = body.split(/\n(?=#{1,6} )|\n{2,}/);
  let best = 0;
  let score = -1;
  blocks.forEach((block, index) => {
    const next = overlap(wanted, `${block}\n${blocks[index + 1] ?? ""}`);
    if (next > score) [best, score] = [index, next];
  });
  return blocks.slice(best).join("\n\n").slice(0, max);
};

export interface KnowledgeLookupDeps {
  readonly knowledge: KnowledgeBaseServiceShape;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly root: string;
}

export type KnowledgeLookupResult =
  | { readonly kind: "found"; readonly page: KnowledgePage }
  | { readonly kind: "none" }
  /** Some of the search did not finish, so nobody can say that there is no page. */
  | { readonly kind: "slow" }
  | { readonly kind: "failed" };

/** The best page the voice may read. Never throws: a missing answer is an honest one. */
export const findKnowledgePage = (
  deps: KnowledgeLookupDeps,
  topic: string,
): Effect.Effect<KnowledgeLookupResult> =>
  Effect.gen(function* () {
    const wanted = contentWords(topic);
    if (wanted.length === 0) return { kind: "none" } as const;
    // Raw words, not stems: the page search matches text as written.
    const query = topic
      .split(/\s+/)
      .filter((word) => contentWords(word).length > 0)
      .join(" ");
    const found = yield* Effect.forEach(
      FOLDERS,
      (prefix) =>
        deps.knowledge.search({ query, prefix, limit: 8 }).pipe(
          // A folder that is missing or slow costs its own pages, not the answer.
          Effect.orElseSucceed(() => "failed" as const),
          Effect.timeoutOrElse({
            duration: SEARCH_TIMEOUT,
            orElse: () => Effect.succeed("slow" as const),
          }),
        ),
      { concurrency: "unbounded" },
    );
    const rank = (hit: {
      readonly title: string;
      readonly path: string;
      readonly snippet: string;
    }) =>
      2 * overlap(wanted, `${hit.title} ${hit.path.replaceAll(/[-_/.]/g, " ")}`) +
      overlap(wanted, hit.snippet);
    if (found.every((hits) => hits === "failed")) return { kind: "failed" } as const;
    const hits = found
      .flatMap((entry) => (typeof entry === "string" ? [] : entry))
      .filter((hit) => !isPrivatePath(hit.path) && !isPrivatePath(hit.title))
      .toSorted((left, right) => rank(right) - rank(left) || right.score - left.score)
      .slice(0, 4);
    const nothing = { kind: found.includes("slow") ? "slow" : "none" } as const;
    // Nothing to open, so the disk has no say in the answer.
    if (hits.length === 0) return nothing;
    const rootReal = yield* deps.fileSystem.realPath(deps.root);
    for (const hit of hits) {
      // An allowed name can be a link into a private folder, so judge where it really points.
      const real = yield* deps.fileSystem
        .realPath(deps.path.join(rootReal, hit.path))
        .pipe(Effect.orElseSucceed(() => null));
      const inside = real === null ? null : deps.path.relative(rootReal, real);
      if (
        inside === null ||
        isPrivatePath(inside) ||
        !FOLDERS.some((folder) => inside.startsWith(`${folder}${deps.path.sep}`))
      )
        continue;
      const page = yield* deps.knowledge
        .read({ path: inside, maxChars: 64_000 })
        .pipe(Effect.orElseSucceed(() => null));
      // A page too long to check in full is left out rather than half checked.
      if (page === null || page.truncated || isPrivateContent(`${hit.title}\n${page.content}`))
        continue;
      if (overlap(wanted, `${hit.title}\n${page.content}`) < 0.5) continue;
      const text = bestPassage(withoutSecretLines(page.content), topic);
      if (text.trim() === "") continue;
      return {
        kind: "found",
        page: { title: hit.title, path: inside, updatedAt: Date.parse(hit.updatedAt), text },
      } as const;
    }
    return nothing;
  }).pipe(Effect.orElseSucceed(() => ({ kind: "failed" }) as const));
