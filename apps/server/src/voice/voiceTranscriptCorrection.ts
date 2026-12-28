import {
  ProviderInstanceId,
  TrimmedNonEmptyString,
  type ModelSelection,
  type ProviderInstanceConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

import { isDirectedConfirmation, isYes } from "./voiceDirectorChanges.ts";
import { COMMAND_WORDS } from "./voiceDirectorListener.ts";

export interface VoiceSttVocabulary {
  readonly prompt: string;
  readonly terms: ReadonlyArray<string>;
}

const CORE_DOMAIN_TERMS: ReadonlyArray<string> = [
  "CodeWrench",
  "Director",
  "Qwen4",
  "Qwen3",
  "Codex",
  "Neon",
  "Gemini",
  "Claude",
  "Opus",
  "Sonnet",
  "Haiku",
  "Antigravity",
  "DeepSeek",
  "OpenRouter",
  "CheaperInference",
  "GitHub",
  "PR",
  "GPU",
];

/**
 * Common short/everyday English words we never rewrite via fuzzy distance matching,
 * so dynamic vocabulary normalization cannot mangle normal speech.
 */
const FUZZY_STOPWORDS = new Set([
  "about",
  "after",
  "again",
  "agent",
  "agents",
  "always",
  "another",
  "answer",
  "around",
  "because",
  "before",
  "being",
  "between",
  "board",
  "cancel",
  "change",
  "check",
  "client",
  "could",
  "create",
  "current",
  "default",
  "director",
  "doing",
  "email",
  "every",
  "expired",
  "first",
  "focus",
  "going",
  "great",
  "handle",
  "having",
  "hello",
  "items",
  "launch",
  "latest",
  "listen",
  "local",
  "maybe",
  "message",
  "model",
  "models",
  "morning",
  "never",
  "nothing",
  "online",
  "other",
  "pause",
  "pending",
  "please",
  "preview",
  "project",
  "provider",
  "question",
  "queue",
  "really",
  "resume",
  "retry",
  "review",
  "right",
  "running",
  "screen",
  "second",
  "session",
  "should",
  "since",
  "start",
  "status",
  "still",
  "switch",
  "system",
  "thanks",
  "their",
  "there",
  "these",
  "think",
  "those",
  "thread",
  "today",
  "tomorrow",
  "update",
  "using",
  "waiting",
  "where",
  "which",
  "while",
  "working",
  "would",
]);

interface StaticCorrectionRule {
  readonly pattern: RegExp;
  readonly replace: string | ((match: string, ...groups: string[]) => string);
}

/**
 * High-precision phonetic/ASR corrections for CodeWrench, model names, and tools.
 * Applied deterministically so transcripts shown to the user AND passed to the Director
 * are immediately clean even when Faster-Whisper or on-device iOS STT mishears domain jargon.
 */
const STATIC_CORRECTION_RULES: ReadonlyArray<StaticCorrectionRule> = [
  // Qwen4 / Qwen3 / Qwen model variants ("quen4", "quen 4", "qwen 4", "gwen 4", "kwen 4", "quinn 4")
  {
    pattern: /\b(?:quen|qwen|kwen|gwen|quinn|qwin|q-?win)\s*[-]?\s*4\b/gi,
    replace: "Qwen4",
  },
  {
    pattern: /\b(?:quen|qwen|kwen|gwen|quinn|qwin)\s*[-]?\s*38\b/gi,
    replace: "Qwen38",
  },
  {
    pattern: /\b(?:quen|qwen|kwen|gwen|quinn|qwin)\s*[-]?\s*3\b/gi,
    replace: "Qwen3",
  },
  {
    pattern: /\b(?:quen|kwen)\b(?=\s+(?:model|models|local|gpu|35b|32b|72b|coder|think|low)\b)/gi,
    replace: "Qwen",
  },
  {
    pattern: /\b(local\s+)(?:quen|kwen)\b/gi,
    replace: "$1Qwen",
  },
  // CodeWrench / Codex / Antigravity / DeepSeek / OpenRouter / CheaperInference / Claude
  {
    pattern: /\bcode\s*[-]?\s*wrench\b/gi,
    replace: "CodeWrench",
  },
  {
    pattern: /\b(?:code\s+x|codix|co-?dex)('s)?\b/gi,
    replace: (_match, possessive?: string) => `Codex${possessive ?? ""}`,
  },
  {
    pattern: /\banti\s*[-]?\s*gravity\b/gi,
    replace: "Antigravity",
  },
  {
    pattern: /\bdeep\s*[-]?\s*seek\b/gi,
    replace: "DeepSeek",
  },
  {
    pattern: /\bopen\s*[-]?\s*router\b/gi,
    replace: "OpenRouter",
  },
  {
    pattern: /\bcheaper\s*[-]?\s*inference\b/gi,
    replace: "CheaperInference",
  },
  {
    pattern: /\bclaud('s)?\b/gi,
    replace: (_match, possessive?: string) => `Claude${possessive ?? ""}`,
  },
  {
    pattern: /\bgit\s*[-]?\s*hub\b/gi,
    replace: "GitHub",
  },
  {
    pattern: /\bg\s+p\s+u\b/gi,
    replace: "GPU",
  },
];

const readCustomModelTerms = (instance: ProviderInstanceConfig): ReadonlyArray<string> => {
  const config: unknown = instance.config;
  if (typeof config !== "object" || config === null) return [];
  const raw = (config as Record<string, unknown>).customModels;
  if (!Array.isArray(raw)) return [];
  const out: Array<string> = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push(item.trim());
    } else if (typeof item === "object" && item !== null) {
      const rec = item as Record<string, unknown>;
      if (typeof rec.slug === "string" && rec.slug.trim()) out.push(rec.slug.trim());
      if (typeof rec.name === "string" && rec.name.trim()) out.push(rec.name.trim());
      if (typeof rec.displayName === "string" && rec.displayName.trim()) {
        out.push(rec.displayName.trim());
      }
    }
  }
  return out;
};

/** A name as a hint for the recogniser: one line, without anything that could end the list. */
const spokenName = (raw: string): string =>
  raw
    .replace(/[^\p{L}\p{N}\s.'’&+_-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
/** "AcmeBooks" and "acme-portal" are nobody's ordinary words. "Home" and "Orders" are. */
const isDistinctive = (name: string): boolean =>
  /^[\p{L}\p{N}_-]+$/u.test(name) && (/\p{Ll}\p{Lu}/u.test(name) || /[\d_-]/.test(name));
const MAX_APPS = 16;
const MAX_OTHER_NAMES = 24;
const MAX_PROJECTS = 12;
const MAX_THREAD_WORDS = 16;

/**
 * Builds a live Faster-Whisper vocabulary prompt and canonical term list from
 * ServerSettings, ProviderRegistry, and AgentWorkspace, with the names the owner gave their own
 * apps, projects and threads. Those are listened for. Only an app, project or other name that is
 * nobody's ordinary word may also change what was written down, and a thread's words never do.
 */
export const buildVoiceSttVocabulary = (input?: {
  readonly settings?: ServerSettings | null;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly agentNames?: ReadonlyArray<string>;
  readonly appNames?: ReadonlyArray<string>;
  /** Companies and tools the owner talks about that are not connected here. */
  readonly otherNames?: ReadonlyArray<string>;
  readonly projectNames?: ReadonlyArray<string>;
  readonly threadTitles?: ReadonlyArray<string>;
}): VoiceSttVocabulary => {
  const seenLower = new Set<string>();
  const terms: Array<string> = [];
  /** Everything worth listening for. Only `terms` may also change what was written down. */
  const hints: Array<string> = [];

  const add = (raw: string | null | undefined, hintOnly = false) => {
    const cleaned = raw?.trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 64) return;
    const key = cleaned.toLowerCase();
    // A name the owner lists in plain letters is only listened for, even when an agent shares it:
    // "Hi Jesper" must not become a greeting for an agent called Jasper.
    if (seenLower.has(key)) return;
    seenLower.add(key);
    hints.push(cleaned);
    if (!hintOnly) terms.push(cleaned);
  };

  for (const term of CORE_DOMAIN_TERMS) add(term);

  const addOwn = (name: string) => {
    const spoken = spokenName(name);
    add(spoken, !isDistinctive(spoken));
  };
  for (const name of (input?.appNames ?? []).slice(0, MAX_APPS)) addOwn(name);
  for (const name of (input?.otherNames ?? []).slice(0, MAX_OTHER_NAMES)) addOwn(name);

  if (input?.agentNames) {
    for (const name of input.agentNames.slice(0, 24)) add(name);
  }

  for (const name of (input?.projectNames ?? []).slice(0, MAX_PROJECTS)) addOwn(name);

  if (input?.providers) {
    for (const provider of input.providers) {
      if (!provider.enabled) continue;
      add(provider.displayName);
      add(provider.instanceId);
      for (const model of provider.models.slice(0, 8)) {
        add(model.name);
        add(model.slug);
      }
    }
  }

  if (input?.settings) {
    for (const [id, instance] of Object.entries(input.settings.providerInstances)) {
      if (instance.enabled === false) continue;
      add(instance.displayName);
      add(id);
      for (const modelTerm of readCustomModelTerms(instance).slice(0, 8)) {
        add(modelTerm);
      }
    }
  }

  // A thread's title is a sentence, so only a name in it that is written like one counts.
  const threadWords = (input?.threadTitles ?? [])
    .flatMap((title) => title.match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((word) => /\p{Ll}\p{Lu}/u.test(word));
  for (const word of [...new Set(threadWords)].slice(0, MAX_THREAD_WORDS)) add(word, true);

  // Faster-Whisper initial_prompt works best as a natural, concise hint under ~550 chars.
  const promptTerms: Array<string> = [];
  let charBudget = 520;
  for (const term of hints) {
    const cost = term.length + 2;
    if (cost > charBudget) continue;
    promptTerms.push(term);
    charBudget -= cost;
  }

  const prompt = `CodeWrench Director voice call. Vocabulary: ${promptTerms.join(", ")}.`;
  return { prompt, terms };
};

const damerauLevenshteinAtMost1 = (a: string, b: string): boolean => {
  if (a === b) return true;
  const lenDiff = Math.abs(a.length - b.length);
  if (lenDiff > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    edits++;
    if (edits > 1) return false;
    // Adjacent transposition (e.g. "Qewn4" -> "Qwen4")
    if (i + 1 < a.length && j + 1 < b.length && a[i] === b[j + 1] && a[i + 1] === b[j]) {
      i += 2;
      j += 2;
      continue;
    }
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  if (i < a.length || j < b.length) edits++;
  return edits <= 1;
};

/** Whether a name is a word the call acts on, or one slip away from it: "conFirm", "Discord". */
const isNearCommand = (name: string): boolean => {
  const lower = name.toLowerCase();
  if (COMMAND_WORDS.has(lower)) return true;
  for (const word of COMMAND_WORDS)
    if (word.length >= 4 && damerauLevenshteinAtMost1(lower, word)) return true;
  return false;
};

/** Little words, and words that start an order: with one of these, two words were meant as two. */
const STAYS_APART = new Set(
  (
    "a add all am an and any are as ask at be big buy by call can close cut day did do end few find for " +
    "get go got had has he her him his how i if in is it its let log look make may me mid move my new no " +
    "not now of off old on one open or our out over own per pull push put read run say see send set " +
    "she show sign so start stop take tell the to too top try turn two up us use via was way we web who " +
    "why with work yes yet you"
  ).split(" "),
);
/**
 * A one-word name is often written down as two: "miss ive", "acme books". They are joined where the
 * name itself has a capital inside, or where one half is too short to be much of a word.
 */
const joinSplitNames = (text: string, terms: ReadonlyArray<string>): string => {
  const names = new Map<string, string>();
  for (const term of terms) if (/^[A-Za-z]{6,40}$/.test(term)) names.set(term.toLowerCase(), term);
  if (names.size === 0) return text;
  return text.replace(
    /\b([A-Za-z]{2,})(?:\s+|-)(?=([A-Za-z]{2,})\b)/g,
    (whole, first: string, second: string) => {
      const name = names.get(`${first}${second}`.toLowerCase());
      if (name === undefined) return whole;
      const halves = [first.toLowerCase(), second.toLowerCase()];
      if (
        halves.some(
          (half) => STAYS_APART.has(half) || FUZZY_STOPWORDS.has(half) || COMMAND_WORDS.has(half),
        )
      )
        return whole;
      const atCapital = /^[a-z]\p{Lu}$/u.test(name.slice(first.length - 1, first.length + 1));
      return atCapital || halves.some((half) => half.length <= 3) ? first : whole;
    },
  );
};

/**
 * Corrects domain-specific STT typos (e.g. "quen4 model" -> "Qwen4 model",
 * "code wrench" -> "CodeWrench", and close misspellings of live agent/provider names)
 * while preserving the speaker's natural phrasing.
 */
export const correctVoiceTranscript = (text: string, vocab?: VoiceSttVocabulary): string => {
  const trimmed = text.trim();
  if (!trimmed) return "";

  let out = trimmed;
  for (const rule of STATIC_CORRECTION_RULES) {
    out =
      typeof rule.replace === "string"
        ? out.replace(rule.pattern, rule.replace)
        : out.replace(rule.pattern, rule.replace);
  }

  const terms = (vocab?.terms ?? []).filter((term) => !isNearCommand(term));
  if (terms.length > 0) out = repairNames(out, terms);
  // The names above cannot spell a yes. This holds whatever is added to them later: only the words
  // as they were heard may confirm anything.
  const decides = (words: string) => isDirectedConfirmation(words) || isYes(words);
  return decides(out) && !decides(trimmed) ? trimmed : out;
};

const repairNames = (text: string, terms: ReadonlyArray<string>): string => {
  const out = joinSplitNames(text, terms);

  // Build single-token lookup for distinctive live terms (provider IDs, model slugs, agent names)
  // that are >= 6 chars and not common English words, allowing exact case restoration
  // and conservative 1-edit typo repair (e.g. "antigravty" -> "Antigravity").
  const exactMap = new Map<string, string>();
  const fuzzyCandidates: Array<{ readonly lower: string; readonly canonical: string }> = [];

  for (const term of terms) {
    if (/\s/.test(term)) continue;
    const lower = term.toLowerCase();
    if (lower.length < 4 || FUZZY_STOPWORDS.has(lower)) continue;
    // Only preserve casing for proper/branded/slug terms (uppercase, digits, hyphens, or mixed case)
    if (/[A-Z0-9_-]/.test(term)) {
      exactMap.set(lower, term);
    }
    if (lower.length >= 6 && /^[a-z][a-z0-9-]+$/.test(lower)) {
      fuzzyCandidates.push({ lower, canonical: term });
    }
  }

  if (exactMap.size === 0 && fuzzyCandidates.length === 0) return out;

  return out.replace(/\b[A-Za-z][A-Za-z0-9-]{3,}\b/g, (token) => {
    const lower = token.toLowerCase();
    if (FUZZY_STOPWORDS.has(lower)) return token;
    const exact = exactMap.get(lower);
    if (exact) return exact;
    if (lower.length < 6) return token;
    let matched: string | null = null;
    for (const candidate of fuzzyCandidates) {
      // Same starting letter dramatically cuts false positives while catching almost all ASR typos.
      if (candidate.lower[0] !== lower[0]) continue;
      if (damerauLevenshteinAtMost1(lower, candidate.lower)) {
        if (matched !== null && matched !== candidate.canonical) {
          // Ambiguous match — leave original token untouched.
          return token;
        }
        matched = candidate.canonical;
      }
    }
    return matched ?? token;
  });
};

const normalizeHint = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const DEFAULT_MODEL_BY_DRIVER: Readonly<Record<string, string>> = {
  antigravity: "gemini-4-neon",
  codex: "gpt-5.4",
  claudeAgent: "claude-sonnet-5-5",
  cursor: "auto",
};

const pickDefaultModelForConfig = (instance: ProviderInstanceConfig): string | null => {
  const custom = readCustomModelTerms(instance);
  if (custom.length > 0) return custom[0]!;
  const env = new Map(
    (instance.environment ?? []).map((entry) => [entry.name, entry.value.trim()]),
  );
  const fromEnv =
    env.get("ANTHROPIC_MODEL") ||
    env.get("ANTHROPIC_DEFAULT_SONNET_MODEL") ||
    env.get("ANTHROPIC_DEFAULT_HAIKU_MODEL");
  if (fromEnv) return fromEnv;
  return DEFAULT_MODEL_BY_DRIVER[instance.driver] ?? null;
};

/**
 * Resolves a spoken model or provider hint (e.g. "local Qwen4", "Neon", "DeepSeek",
 * "Claude Sonnet", "Codex") against live ProviderRegistry + ServerSettings into a concrete
 * ModelSelection suitable for launching sessions or creating agents.
 */
export const resolveVoiceModelSelection = (input: {
  readonly hint?: string | null;
  readonly settings?: ServerSettings | null;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly fallback?: ModelSelection | null;
}): ModelSelection | null => {
  const rawHint = input.hint?.trim();
  const normalizedHint = rawHint ? normalizeHint(rawHint) : "";
  const tokens = normalizedHint ? normalizedHint.split(" ").filter((t) => t.length > 0) : [];

  interface Candidate {
    readonly instanceId: string;
    readonly model: string;
    readonly score: number;
  }

  const candidates: Array<Candidate> = [];

  const scoreMatch = (haystackParts: ReadonlyArray<string>, readyBonus: number): number => {
    if (tokens.length === 0) return readyBonus;
    const haystack = normalizeHint(haystackParts.join(" "));
    if (!haystack) return 0;
    let score = 0;
    if (haystack.includes(normalizedHint)) score += 60;
    let matchedTokens = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) {
        matchedTokens++;
        score += token.length >= 4 ? 22 : 12;
      }
    }
    if (matchedTokens === 0) return 0;
    if (matchedTokens === tokens.length) score += 25;
    return score + readyBonus;
  };

  // 1. Live ProviderRegistry catalog (includes built-in models like gemini-4-neon & live status)
  for (const provider of input.providers ?? []) {
    if (!provider.enabled) continue;
    const readyBonus = provider.status === "ready" ? 15 : provider.status === "warning" ? 5 : 0;
    const models = provider.models.length > 0 ? provider.models : [];
    for (const model of models) {
      const score = scoreMatch(
        [provider.instanceId, provider.displayName ?? "", provider.driver, model.slug, model.name],
        readyBonus + (model.isCustom ? 4 : 0),
      );
      if (score > 0 || tokens.length === 0) {
        candidates.push({ instanceId: provider.instanceId, model: model.slug, score });
      }
    }
  }

  // 2. ServerSettings providerInstances fallback (covers test envs or instances with customModels)
  if (input.settings) {
    for (const [instanceId, instance] of Object.entries(input.settings.providerInstances)) {
      if (instance.enabled === false) continue;
      const customModels = readCustomModelTerms(instance);
      const modelSlugs =
        customModels.length > 0
          ? customModels
          : (() => {
              const fallbackModel = pickDefaultModelForConfig(instance);
              return fallbackModel ? [fallbackModel] : [];
            })();
      for (const slug of modelSlugs) {
        const score = scoreMatch(
          [instanceId, instance.displayName ?? "", instance.driver, slug],
          instanceId === "local" ? 10 : 5,
        );
        if (score > 0 || tokens.length === 0) {
          candidates.push({ instanceId, model: slug, score });
        }
      }
    }
  }

  if (tokens.length > 0 && candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0]!;
    if (best.score >= 18) {
      return {
        instanceId: ProviderInstanceId.make(best.instanceId),
        model: TrimmedNonEmptyString.make(best.model),
      };
    }
  }

  if (input.fallback) return input.fallback;

  // Sensible default when no hint matched: textGenerationModelSelection -> highest-scoring ready candidate
  const textGen = input.settings?.textGenerationModelSelection;
  if (textGen?.instanceId && textGen.model) {
    return {
      instanceId: ProviderInstanceId.make(textGen.instanceId),
      model: TrimmedNonEmptyString.make(textGen.model),
    };
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0]!;
    return {
      instanceId: ProviderInstanceId.make(best.instanceId),
      model: TrimmedNonEmptyString.make(best.model),
    };
  }

  return null;
};
