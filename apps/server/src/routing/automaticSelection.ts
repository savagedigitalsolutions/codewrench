import type {
  JevAdvice,
  ModelSelection,
  RoutingDecision,
  RoutingLadder,
  RoutingPreference,
  ServerProvider,
} from "@t3tools/contracts";
import {
  modelInScope,
  windowCoversAllModels,
  windowScope,
} from "../provider/ProviderQuotaStore.ts";

type Capability = JevAdvice["capability"];
type Effort = JevAdvice["effort"];

export interface SelectionAdvice {
  readonly judge: RoutingDecision["judge"];
  readonly capability: Capability;
  readonly effort: Effort;
  readonly capabilityConfidence: number;
  readonly effortConfidence: number;
}
export interface WeeklyPace {
  readonly usedPercent: number;
  readonly elapsedPercent: number;
  /** When the weekly window resets, for the panel's forecast. */
  readonly resetsAt?: string;
}

/** Below this the router keeps whatever the message arrived with. */
export const MIN_CONFIDENCE = 0.6;
// Points of weekly allowance used beyond the share of the week that has passed.
const AHEAD = 10;
const WELL_AHEAD = 25;

const EFFORT_OPTION_IDS = ["effort", "reasoningEffort"];
const CAPABILITIES = ["basic", "standard", "advanced"] as const;
const EFFORTS = ["low", "medium", "high"] as const;
/** Every effort a provider may offer, lowest first; the judge only ever names the middle three. */
const EFFORT_ORDER: readonly string[] = ["minimal", "low", "medium", "high", "xhigh", "max"];
const FOLLOW_UP =
  /^(continue|go on|go ahead|proceed|keep going|yes|yep|yeah|ok|okay|sure|do it|next|please do|sounds good|thanks|thank you)\b[\s.!]*$/i;
// Genuinely hard signals only. Everyday words (plan, design, review, audit, refactor, debug, fix)
// describe most coding work and are no evidence that a top-tier model is needed: they sent 427
// of 520 audited decisions to the two dearest models.
const ADVANCED_SIGNALS = [
  // Design across several services or repositories.
  "system design|distributed systems?|micro-?services?|cross-service",
  "across (?:the )?(?:services|systems|repos|repositories)|multi-?repo\\w*",
  "(?:several|multiple|many) (?:repos|repositories)",
  "architect(?:ure|ural)\\s+(?:review|redesign|decision|change|overhaul)s?|re-?architect\\w*",
  // Security review.
  "security\\s+(?:review|audit|vulnerabilit\\w*|incident|breach|hole|flaw)s?|vulnerabilit\\w*",
  "penetration test\\w*|threat model\\w*|CVE-\\d{4}",
  // Data migration.
  "(?:data|database|db|schema)\\s+migrations?",
  "migrat\\w*\\s+(?:the\\s+|our\\s+)?(?:data|database|db|schema)",
  // Production incidents and outages.
  "production\\s+(?:incident|outage|emergency|is down|down)|outages?|incident response",
  "post-?mortem|sev-?[01]",
  // Concurrency and memory faults.
  "race conditions?|data races?|deadlock\\w*|memory leaks?",
  // Performance profiling.
  "profil(?:ing|er)|flame ?graphs?|performance\\s+(?:profile|regression|bottleneck)s?",
];
const ADVANCED = new RegExp(`\\b(?:${ADVANCED_SIGNALS.join("|")})\\b`, "i");
/** Only a very long message counts as a signal of its own; two paragraphs of context do not. */
const LONG_PROMPT = 4_000;
const LONG_ATTACHMENTS = 3;
/** Jev must be at least this sure before work moves up to the advanced tier. */
const MIN_ADVANCED_CONFIDENCE = 0.7;
const WORK =
  /\b(implement\w*|fix\w*|build|write|create|add|update|change|remove|delete|deploy|test\w*|install|run|merge|commit|rewrite|convert|generate)\b|[`/\\]|\.\w{2,4}\b/i;
const QUESTION =
  /^(what|whats|what's|where|which|who|when|why|how|is|are|can|does|do|did|show|list|explain|summari[sz]e|define|tell me)\b|\?\s*$/i;

// Writing for a reader: a writing verb, a few words, then something a person will read. Code
// words between the two, or right after the noun, mean the text is about software instead
// ("write a test for the email", "fix the email validation regex", "update the page component").
const WORD = "[\\p{L}\\p{N}_'\u2019-]";
const WRITING_VERB =
  "(?:writ(?:e|ing)|rewrit(?:e|ing)|draft(?:ing)?|edit(?:ing)?|improv(?:e|ing)|updat(?:e|ing)|redo|creat(?:e|ing)|mak(?:e|ing)|fix(?:ing)?|tailor(?:ing)?|polish(?:ing)?|proofread(?:ing)?)";
const READER_NOUN =
  "(?:landing\\s+pages?|home\\s?pages?|web\\s?pages?|about\\s+pages?|docs\\s+pages?|download\\s+pages?|pages?|website\\s+copy|copy|content|wording|headlines?|r[e\u00e9]sum[e\u00e9]s?|cvs?|cover\\s+letters?|job\\s+applications?|application\\s+answers?|portfolios?|bios?|e-?mails?|newsletters?|messages?\\s+to\\s+(?:an?\\s+|the\\s+|my\\s+|our\\s+)?(?:clients?|customers?)|proposals?|reports?|articles?|blog\\s+posts?|posts?|help\\s+articles?|case\\s+stud(?:y|ies)|press\\s+releases?|announcements?|faqs?|pitch(?:es)?|(?:product|meta)\\s+descriptions?)";
const CODE_WORDS = new Set(
  (
    "function functions test tests spec component components endpoint endpoints regex validation " +
    "validator schema migration header headers props prop hook hooks class script scripts query " +
    "queries api route routes type types variable variables file files folder branch handler " +
    "request requests field fields column table module config commit bug error layout css style " +
    "styles styling crash"
  ).split(" "),
);
/** Words that end the stretch just after the noun where a code word would make it a code task. */
const AFTER_STOP = /^(?:about|for|to|on|of|in|with|that|and|or|which|from|so|by|at|the|a|an)$/;
const WRITING_PHRASE = new RegExp(
  `(?<!${WORD})${WRITING_VERB}(?!${WORD})((?:\\s+${WORD}+){0,4}?)\\s+${READER_NOUN}(?!${WORD})(?=((?:\\s+${WORD}+){0,2}))`,
  "giu",
);
const COPY_OF = /\b(?:make|create|made)\s+(?:a|an|another|the|one)\s+copy\b/gi;
const isCodeWord = (word: string) => CODE_WORDS.has(word.toLowerCase().replace(/['\u2019]s$/, ""));

/** True when the task asks for prose a person will read: a page, a résumé, an email, a report. */
export function isWritingTask(task: string): boolean {
  for (const sentence of task.replace(COPY_OF, " ").split(/[.!?;\n]+/)) {
    for (const match of sentence.matchAll(WRITING_PHRASE)) {
      const between = (match[1] ?? "").trim().split(/\s+/);
      if (between.some(isCodeWord)) continue;
      let code = false;
      for (const word of (match[2] ?? "").trim().split(/\s+/)) {
        if (!word || AFTER_STOP.test(word.toLowerCase())) break;
        if (isCodeWord(word)) {
          code = true;
          break;
        }
      }
      if (!code) return true;
    }
  }
  return false;
}

/** A short acknowledgement carries no task of its own; reuse the thread's last judgment. */
export const isFollowUp = (task: string) => task.length <= 40 && FOLLOW_UP.test(task.trim());

/**
 * In a running thread the model is already fixed, so the judge is asked only for skills, and a
 * message this short is a reply to the conversation ("try now", "i ran it"), not a task a skill
 * could be matched to. Of 79 such messages sent to Jev, it called 74 "not a task".
 */
export const isBareReply = (task: string) => task.trim().length <= 40;

const advice = (capability: Capability, effort: Effort, confidence: number): SelectionAdvice => ({
  judge: "local",
  capability,
  effort,
  capabilityConfidence: confidence,
  effortConfidence: confidence,
});

/**
 * Rules that need no network call. Only clear signals move a model. `length` is the whole
 * message's length when `task` has been cut short for the judge.
 */
export function localAdvice(
  task: string,
  attachmentCount: number,
  length = task.length,
): SelectionAdvice {
  const text = task.trim();
  if (ADVANCED.test(text)) return advice("advanced", "high", 0.7);
  // Very long input is a weaker signal than a named hard problem.
  if (Math.max(length, text.length) > LONG_PROMPT || attachmentCount >= LONG_ATTACHMENTS)
    return advice("advanced", "high", 0.6);
  // A short plain question that asks for no work is the clearest case there is.
  if (
    text.length <= 200 &&
    attachmentCount === 0 &&
    QUESTION.test(text) &&
    !WORK.test(text) &&
    !isWritingTask(text)
  )
    return advice("basic", "low", 0.85);
  return advice("standard", "medium", 0.5);
}

/**
 * Jev's view where it is sure, and nothing where it is not. Keyword rules do not fill the gap:
 * they are the fallback for when Jev cannot be asked, and a word like "plan" or "design" in a
 * message Jev found unclear is no reason to move a model.
 */
export function mergeAdvice(jev: JevAdvice): SelectionAdvice {
  // Text that is no task of its own says nothing about effort either.
  const task = jev.capability !== "unknown";
  // Moving up to the dearest tier is the expensive mistake, so it needs a surer judge than the
  // other moves: a doubtful "advanced" is run as standard work.
  const capability =
    jev.capability === "advanced" && jev.confidence.capability < MIN_ADVANCED_CONFIDENCE
      ? "standard"
      : jev.capability;
  return {
    judge: "jev",
    capability,
    effort: task ? jev.effort : "unknown",
    capabilityConfidence: jev.confidence.capability,
    effortConfidence: task ? jev.confidence.effort : 0,
  };
}

// Whole name parts only: "gemini" must not read as "mini".
const BASIC_NAME = /(^|[^a-z])(haiku|mini|nano|flash|fast|lite|air|small)([^a-z]|$)/i;
const ADVANCED_NAME = /(^|[^a-z])(opus|pro|max|ultra)([^a-z]|$)/i;

/** A model's list price per token, or null when it is not known. Used only to order models. */
export type PriceOf = (model: string) => number | null;

/**
 * Three rungs from prices alone, for a family whose names say nothing about size (Luna, Sol,
 * Astra): the cheapest model is the small one, the dearest the large one, and the middle is the
 * account's default when it sits between them, otherwise the middle price. Needs two price
 * levels; one level is no ladder at all.
 */
function pricedLadder(
  models: ReadonlyArray<ServerProvider["models"][number]>,
  priceOf: PriceOf,
): RoutingLadder {
  const priced = models.flatMap((model) => {
    const price = priceOf(model.slug);
    return price === null ? [] : [{ model, price }];
  });
  const levels = [...new Set(priced.map((item) => item.price))].sort((a, b) => a - b);
  if (levels.length < 2) return {};
  // Providers list their newest models first, so the first at a price is the one to use.
  const at = (price: number) => priced.find((item) => item.price === price)!.model;
  const low = at(levels[0]!);
  const high = at(levels.at(-1)!);
  const preferred = priced.find((item) => item.model.isDefault);
  if (levels.length === 2)
    return preferred?.model.slug === low.slug
      ? { standard: low.slug, advanced: high.slug }
      : { basic: low.slug, standard: high.slug };
  const between = levels.slice(1, -1);
  const middle =
    preferred && between.includes(preferred.price)
      ? preferred.model
      : at(between[Math.floor((between.length - 1) / 2)]!);
  return { basic: low.slug, standard: middle.slug, advanced: high.slug };
}

/**
 * The ladder is worked out, not set by hand. Tiers are read from the names every provider family
 * uses (haiku, mini, flash for small; opus, pro, max for large), with the account's default
 * model as the middle. Where the names say nothing, prices order the models instead. A rung the
 * person chose in settings replaces the worked-out one; the rest stay automatic. A tier with no
 * clear model stays empty and the router adapts effort only for it.
 */
export function resolveLadder(
  provider: ServerProvider,
  configured: RoutingLadder | undefined,
  priceOf: PriceOf = () => null,
): RoutingLadder {
  // Custom models are left out where an account has built-in ones, since a slug someone typed
  // says little about its size. An account that serves only custom models (an API endpoint, a
  // local gateway) is read from those, so its flash model can take simple work.
  const builtIn = provider.models.filter((model) => !model.isCustom);
  const models = builtIn.length > 0 ? builtIn : provider.models;
  const current = models.filter((model) => !model.isLegacy);
  const named = (pattern: RegExp) =>
    (
      current.find((model) => pattern.test(model.slug)) ??
      models.find((model) => pattern.test(model.slug))
    )?.slug;
  // Haiku, Sonnet and Opus name Claude's own tiers; a Claude account on another endpoint serves
  // other families, whose names follow the general rule.
  const claude = provider.driver.toLowerCase().includes("claude") && builtIn.length > 0;
  const basic = named(claude ? /haiku/i : BASIC_NAME);
  const advanced = named(claude ? /opus/i : ADVANCED_NAME);
  const standard =
    (claude ? named(/sonnet/i) : undefined) ??
    current.find((model) => model.isDefault && model.slug !== basic && model.slug !== advanced)
      ?.slug;
  const byName = {
    ...(basic ? { basic } : {}),
    ...(standard ? { standard } : {}),
    ...(advanced ? { advanced } : {}),
  };
  const byPrice = basic || advanced ? {} : pricedLadder(current.length ? current : models, priceOf);
  return { ...(Object.keys(byPrice).length > 0 ? byPrice : byName), ...configured };
}

/**
 * The ladder used on an account that is not a subscription. `resolveLadder` needs a name hint or
 * two price levels to say anything; a local gateway serving `qwen38`/`qwen38-think` publishes
 * neither, so it produced no ladder at all, `tierOf` was always null, and the free account could
 * never be picked however cheap it was. One `standard` rung at the account's default model makes
 * it eligible for `basic` and `standard` work while leaving `advanced` on a plan. Subscriptions
 * keep an empty ladder, where Auto only trims effort.
 */
export function offloadLadder(
  provider: ServerProvider,
  configured: RoutingLadder | undefined,
  priceOf: PriceOf = () => null,
): RoutingLadder {
  const ladder = resolveLadder(provider, configured, priceOf);
  if (Object.keys(ladder).length > 0) return ladder;
  const model =
    provider.models.find((item) => item.isDefault)?.slug ??
    provider.models.find((item) => !item.isLegacy)?.slug ??
    provider.models[0]?.slug;
  return model ? { ...configured, standard: configured?.standard ?? model } : { ...configured };
}

/**
 * Weekly usage against the calendar, when the account reports a weekly window with a reset.
 * A window that belongs to one model (Claude's `seven_day_fable`) is left to `modelWeeklyPace`:
 * Fable running ahead of its own cap says nothing about Sonnet work on the same account.
 */
export function weeklyPace(provider: ServerProvider, now: number): WeeklyPace | null {
  return worstPace(
    (provider.usageLimits?.windows ?? []).filter(
      (window) =>
        window.kind === "weekly" && window.resetsAt && windowCoversAllModels(provider, window.id),
    ),
    now,
  );
}

/** Weekly usage of one model's own allowance (Fable's on Claude), when the account reports one. */
export function modelWeeklyPace(
  provider: ServerProvider,
  model: string,
  now: number,
): WeeklyPace | null {
  return worstPace(
    (provider.usageLimits?.windows ?? []).filter((window) => {
      if (window.kind !== "weekly" || !window.resetsAt) return false;
      const scope = windowScope(provider, window.id);
      return (
        scope !== null && !windowCoversAllModels(provider, window.id) && modelInScope(model, scope)
      );
    }),
    now,
  );
}

function worstPace(
  windows: ReadonlyArray<NonNullable<ServerProvider["usageLimits"]>["windows"][number]>,
  now: number,
): WeeklyPace | null {
  let worst: WeeklyPace | null = null;
  for (const window of windows) {
    const duration = (window.windowDurationMins ?? 7 * 24 * 60) * 60_000;
    const remaining = Date.parse(window.resetsAt!) - now;
    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > duration) continue;
    const pace = {
      usedPercent: window.usedPercent,
      elapsedPercent: Math.round((1 - remaining / duration) * 100),
      resetsAt: window.resetsAt!,
    };
    if (!worst || pace.usedPercent - pace.elapsedPercent > worst.usedPercent - worst.elapsedPercent)
      worst = pace;
  }
  return worst;
}

const step = <T extends string>(scale: readonly T[], value: T | "unknown", by: number) => {
  const index = scale.indexOf(value as T);
  return index === -1 ? value : scale[Math.max(0, Math.min(scale.length - 1, index + by))]!;
};

/** Applies the user's preference and weekly pacing on top of the judgment. */
export function adjustAdvice(
  judged: SelectionAdvice,
  preference: RoutingPreference,
  pace: WeeklyPace | null,
  task: string,
): { readonly advice: SelectionAdvice; readonly notes: readonly string[] } {
  let { capability, effort } = judged;
  const notes: string[] = [];
  if (preference === "save") {
    effort = step(EFFORTS, effort, -1);
    notes.push("saving usage");
  } else if (preference === "quality") {
    effort = step(EFFORTS, effort, 1);
    if (capability === "basic") capability = "standard";
    notes.push("favouring quality");
  }
  const ahead = pace ? pace.usedPercent - pace.elapsedPercent : 0;
  if (pace && ahead >= AHEAD) {
    // Hard work keeps its model; pacing takes effort first and the model only when far ahead.
    effort = step(EFFORTS, effort, -1);
    if (ahead >= WELL_AHEAD && capability === "standard") capability = "basic";
    notes.push(
      `ahead of weekly pace (${Math.round(pace.usedPercent)}% used, ${pace.elapsedPercent}% of the week gone)`,
    );
  }
  // Saving and pacing never trim hard work: an advanced task keeps the effort it was judged at
  // (2026-10-27, Owner: "PLEASE IMPLEMENT THIS PLAN"; Opus threads had been left on medium for good,
  // since a thread keeps its effort once set).
  if (
    judged.capability === "advanced" &&
    EFFORTS.indexOf(effort as (typeof EFFORTS)[number]) <
      EFFORTS.indexOf(judged.effort as (typeof EFFORTS)[number])
  ) {
    effort = judged.effort;
    notes.push("hard work keeps its effort");
  }
  // Last word: writing a person will read is never judged basic or run on low effort by Auto,
  // whatever the judge, the saving preference or the weekly pace said.
  if (isWritingTask(task) && (capability === "basic" || effort === "low")) {
    if (capability === "basic") capability = "standard";
    if (effort === "low") effort = "medium";
    notes.push("writing for a reader is never turned down");
  }
  return { advice: { ...judged, capability, effort }, notes };
}

const effortDescriptor = (provider: ServerProvider, model: string) => {
  const descriptors =
    provider.models.find((item) => item.slug === model)?.capabilities?.optionDescriptors ?? [];
  for (const descriptor of descriptors)
    if (descriptor.type === "select" && EFFORT_OPTION_IDS.includes(descriptor.id))
      return descriptor;
  return undefined;
};

/** The effort a selection runs at: its own option, or the model's default when none is set. */
export const effortOf = (selection: ModelSelection, provider?: ServerProvider): string | null => {
  const value = selection.options?.find((option) => EFFORT_OPTION_IDS.includes(option.id))?.value;
  if (typeof value === "string") return value;
  const descriptor = provider && effortDescriptor(provider, selection.model);
  return (
    descriptor?.currentValue ?? descriptor?.options.find((choice) => choice.isDefault)?.id ?? null
  );
};

/**
 * Whether a selection was picked on purpose rather than taken from the configured default: the
 * person changed the picker for this message, or the thread runs something other than the default.
 */
export function pickedOnPurpose(
  current: ModelSelection,
  pinned: boolean,
  defaultSelection: ModelSelection | null | undefined,
): boolean {
  if (pinned) return true;
  // With no default configured, a model outside the ladder can only have been chosen.
  if (!defaultSelection) return true;
  return (
    defaultSelection.instanceId !== current.instanceId || defaultSelection.model !== current.model
  );
}

/** Picks model and effort inside one provider. Returns the input selection when nothing is clear. */
export function chooseSelection(input: {
  readonly provider: ServerProvider;
  readonly current: ModelSelection;
  readonly advice: SelectionAdvice;
  readonly ladder: RoutingLadder;
  readonly priceOf?: PriceOf;
  /**
   * Why a model chosen above Auto's top rung (Fable over Opus) may step down to that rung now:
   * the thread was compacted or split off, so the choice made for the old context has lapsed.
   */
  readonly stepDownAfter?: "compaction" | "split";
  /**
   * The person picked this model for the thread (in the composer, or anything other than the
   * configured default). Only a pick keeps a model outside Auto's three for simple and routine
   * work; a model that came from the default (Fable) steps down to the ladder like any other.
   * Omitted counts as picked.
   */
  readonly pinned?: boolean;
}): { readonly selection: ModelSelection; readonly reason: string } {
  const { provider, current, advice, ladder } = input;
  const price = (model: string) => input.priceOf?.(model) ?? null;
  const notes: string[] = [];
  let model = current.model;
  const top = ladder.advanced;
  const aboveTop =
    top !== undefined &&
    top !== current.model &&
    !Object.values(ladder).includes(current.model) &&
    provider.models.some((item) => item.slug === top) &&
    // With prices, only a dearer model steps down; without them, one chosen on purpose
    // (neither a rung nor the account's default) is taken to be above the top rung.
    (price(current.model) !== null && price(top) !== null
      ? price(current.model)! > price(top)!
      : !provider.models.find((item) => item.slug === current.model)?.isDefault);
  if (input.stepDownAfter && aboveTop) {
    model = top;
    notes.push(
      `stepped down from ${current.model} to ${top} after the ${input.stepDownAfter === "split" ? "split" : "compaction"}`,
    );
  } else if (advice.capability === "unknown" || advice.capabilityConfidence < MIN_CONFIDENCE)
    notes.push("kept the model (no clear signal)");
  else {
    const target = ladder[advice.capability];
    if (!target) notes.push(`kept the model (no ${advice.capability} model for this account)`);
    // Hard work never moves to a cheaper model: the thread is already on something stronger than
    // the top rung (Fable over Opus), and the top rung is a floor for hard work, not a ceiling.
    else if (
      advice.capability === "advanced" &&
      (price(current.model) ?? 0) > (price(target) ?? Number.POSITIVE_INFINITY)
    )
      notes.push("kept the model (it is stronger than Auto's pick for hard work)");
    // Without prices: a model that is neither a rung nor the account's default was chosen on
    // purpose, and may well be stronger than the top rung.
    // Since 2026-11-12 (Owner: "do it") this holds only for a model the person picked: Fable as
    // the default kept simple and routine work on the dearest model.
    else if (
      input.pinned !== false &&
      target !== current.model &&
      !Object.values(ladder).includes(current.model) &&
      !provider.models.find((item) => item.slug === current.model)?.isDefault
    )
      notes.push("kept the model (you chose one outside Auto's three)");
    else if (!provider.models.some((item) => item.slug === target))
      notes.push(`kept the model (${target} is not offered by this account)`);
    else {
      model = target;
      notes.push(`${advice.capability} task`);
    }
  }
  const descriptor = effortDescriptor(provider, model);
  const supported = new Set(
    (
      provider.models.find((item) => item.slug === model)?.capabilities?.optionDescriptors ?? []
    ).map((item) => item.id),
  );
  // Options from another model are meaningless on the new one.
  let options =
    model === current.model
      ? [...(current.options ?? [])]
      : (current.options ?? []).filter((option) => supported.has(option.id));
  if (advice.effort === "unknown" || advice.effortConfidence < MIN_CONFIDENCE)
    notes.push("kept the effort (no clear signal)");
  else if (!descriptor) {
    // A model with no effort setting has nothing to report.
  } else if (!descriptor.options.some((choice) => choice.id === advice.effort))
    notes.push(`kept the effort (this model has no ${advice.effort} setting)`);
  // Effort goes up for any task and down only for a simple one. Lowering it on ordinary or
  // hard work is the change people undo: the judge sees one message, not what it leads to.
  else if (
    advice.capability !== "basic" &&
    EFFORT_ORDER.indexOf(advice.effort) < EFFORT_ORDER.indexOf(effortOf(current, provider) ?? "")
  )
    notes.push("kept the effort (only simple tasks are turned down)");
  else {
    options = [
      ...options.filter((option) => option.id !== descriptor.id),
      { id: descriptor.id, value: advice.effort },
    ];
    notes.push(`${advice.effort} effort`);
  }
  const judge =
    advice.judge === "jev" ? "Jev" : advice.judge === "reused" ? "Last judgment" : "Local rules";
  return {
    selection: {
      instanceId: current.instanceId,
      model,
      ...(options.length > 0 ? { options } : {}),
    },
    reason: `${judge}: ${notes.join(", ")}.`,
  };
}

/** A selection moved to another model on the same account, keeping the options it supports. */
function onModel(provider: ServerProvider, current: ModelSelection, model: string): ModelSelection {
  if (model === current.model) return current;
  const supported = new Set(
    (
      provider.models.find((item) => item.slug === model)?.capabilities?.optionDescriptors ?? []
    ).map((item) => item.id),
  );
  const options = (current.options ?? []).filter((option) => supported.has(option.id));
  return { instanceId: current.instanceId, model, ...(options.length > 0 ? { options } : {}) };
}

/**
 * Protects a model's own weekly allowance (Fable's on Claude, capped at half the week). When the
 * selected model's allowance is used faster than the week passes, work nobody pinned to it runs on
 * the account's top rung instead (Opus). Null when nothing changes.
 */
export function spareModelAllowance(input: {
  readonly provider: ServerProvider;
  readonly selection: ModelSelection;
  readonly ladder: RoutingLadder;
  readonly now: number;
}): { readonly selection: ModelSelection; readonly note: string } | null {
  const { provider, selection, ladder } = input;
  const top = ladder.advanced;
  if (!top || top === selection.model || !provider.models.some((item) => item.slug === top))
    return null;
  const pace = modelWeeklyPace(provider, selection.model, input.now);
  if (!pace || pace.usedPercent - pace.elapsedPercent < AHEAD) return null;
  return {
    selection: onModel(provider, selection, top),
    note: `${selection.model}'s own weekly allowance is ahead of pace (${Math.round(pace.usedPercent)}% used, ${pace.elapsedPercent}% of the week gone), so ${top} runs it`,
  };
}

/**
 * Where a held thread goes when its work turns hard: the account's top, which is the configured
 * default when it is on this account (Fable) and the ladder's advanced rung otherwise. Null when
 * the thread already runs at or above it, or when that cannot be told.
 */
export function stepUpTarget(input: {
  readonly provider: ServerProvider;
  readonly current: ModelSelection;
  readonly ladder: RoutingLadder;
  readonly defaultSelection?: ModelSelection | null | undefined;
  readonly priceOf?: PriceOf;
}): ModelSelection | null {
  const { provider, current, ladder } = input;
  const offered = (model: string | undefined) =>
    model !== undefined && provider.models.some((item) => item.slug === model);
  const fromDefault =
    input.defaultSelection &&
    input.defaultSelection.instanceId === current.instanceId &&
    offered(input.defaultSelection.model)
      ? input.defaultSelection
      : null;
  const topModel = fromDefault?.model ?? ladder.advanced;
  if (!topModel || !offered(topModel) || topModel === current.model) return null;
  const price = (model: string) => input.priceOf?.(model) ?? null;
  const currentPrice = price(current.model);
  const topPrice = price(topModel);
  let below: boolean;
  if (currentPrice !== null && topPrice !== null) below = currentPrice < topPrice;
  else {
    // Without prices, the ladder orders the rungs and a model above the ladder (Fable) sits on top.
    const rank = (model: string) =>
      model === ladder.basic
        ? 1
        : model === ladder.standard
          ? 2
          : model === ladder.advanced
            ? 3
            : model === fromDefault?.model
              ? 4
              : null;
    const currentRank = rank(current.model);
    const topRank = rank(topModel);
    below = currentRank !== null && topRank !== null && currentRank < topRank;
  }
  if (!below) return null;
  if (!fromDefault) return onModel(provider, current, topModel);
  // The default's options (its effort), but never a lower effort than the thread already runs.
  const descriptor = effortDescriptor(provider, topModel);
  if (!descriptor) return fromDefault;
  const currentEffort = effortOf(current, provider);
  const defaultEffort = effortOf(fromDefault, provider);
  const effort =
    currentEffort !== null &&
    descriptor.options.some((choice) => choice.id === currentEffort) &&
    EFFORT_ORDER.indexOf(currentEffort) > EFFORT_ORDER.indexOf(defaultEffort ?? "")
      ? currentEffort
      : defaultEffort;
  const options = [
    ...(fromDefault.options ?? []).filter((option) => option.id !== descriptor.id),
    ...(effort ? [{ id: descriptor.id, value: effort }] : []),
  ];
  return {
    instanceId: current.instanceId,
    model: topModel,
    ...(options.length > 0 ? { options } : {}),
  };
}

const RUNGS = [undefined, "basic", "standard", "advanced"] as const;

/**
 * Where a model sits on an account: 1 basic, 2 standard, 3 advanced, 4 above the ladder (Fable
 * over Opus). Prices place a model that is not a rung; without them, a model outside the ladder
 * that is not the account's default is taken to be above it. Null when it cannot be told.
 */
export function ladderRank(
  provider: ServerProvider,
  model: string,
  ladder: RoutingLadder,
  priceOf: PriceOf = () => null,
): number | null {
  if (model === ladder.basic) return 1;
  if (model === ladder.standard) return 2;
  if (model === ladder.advanced) return 3;
  const price = priceOf(model);
  const top = ladder.advanced ? priceOf(ladder.advanced) : null;
  if (price !== null && top !== null) {
    if (price > top) return 4;
    const standard = ladder.standard ? priceOf(ladder.standard) : null;
    const basic = ladder.basic ? priceOf(ladder.basic) : null;
    if (basic !== null && price <= basic) return 1;
    if (standard !== null && price <= standard) return 2;
    return 3;
  }
  if (!ladder.advanced) return null;
  const offered = provider.models.find((item) => item.slug === model);
  return offered && !offered.isDefault ? 4 : null;
}

/**
 * Keeps work an agent created at or below a ceiling rung: its parent's model, and never above the
 * account's top rung (Opus) unless the agent named a model. Null when nothing changes.
 */
export function capSelection(input: {
  readonly provider: ServerProvider;
  readonly selection: ModelSelection;
  readonly ladder: RoutingLadder;
  readonly maxRank: number;
  readonly priceOf?: PriceOf;
}): { readonly selection: ModelSelection; readonly note: string } | null {
  const { provider, selection, ladder } = input;
  const rank = ladderRank(provider, selection.model, ladder, input.priceOf);
  if (rank === null || rank <= input.maxRank) return null;
  const rung = RUNGS[Math.max(1, Math.min(3, input.maxRank))]!;
  const target = ladder[rung] ?? ladder.advanced;
  if (!target || target === selection.model || !provider.models.some((m) => m.slug === target))
    return null;
  return {
    selection: onModel(provider, selection, target),
    note: `work an agent started without naming a model runs at most on ${target}`,
  };
}
