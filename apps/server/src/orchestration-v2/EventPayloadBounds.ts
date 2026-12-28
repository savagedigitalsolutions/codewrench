import type {
  OrchestrationV2ContextHandoff,
  OrchestrationV2TurnItem,
  TurnItemId,
} from "@t3tools/contracts";
import { compactDynamicToolOutput, toolOutputIndicatesFailure } from "@t3tools/shared/toolOutput";

/**
 * Maximum persisted UTF-8 JSON byte length for `dynamic_tool` turn-item `output`
 * payloads written to `orchestration_events` and its projection table.
 * Matches the 32 KiB detail bound used by wire projections.
 */
export const MAX_DYNAMIC_TOOL_OUTPUT_BYTES = 32_768;

/**
 * Maximum persisted UTF-8 JSON byte length for `command_execution` turn-item
 * `output` payloads written to `orchestration_events` and its projection table.
 * Matches the 32 KiB detail bound used by wire projections and `dynamic_tool`.
 */
export const MAX_COMMAND_EXECUTION_OUTPUT_BYTES = 32_768;

/**
 * Maximum number of omitted `TurnItemId` entries persisted on a context handoff's
 * `history.omittedItemIds` or `delivery.omittedItemIds` arrays.
 * The integer `history.omittedItems` counter always retains the exact total count.
 */
export const MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS = 64;

/** Maximum persisted UTF-8 byte length for `context-handoff.updated` `summaryText`. */
export const MAX_CONTEXT_HANDOFF_SUMMARY_BYTES = 32_768;

/** Maximum persisted UTF-8 byte length for `context-handoff.updated` `history.coverage`. */
export const MAX_CONTEXT_HANDOFF_HISTORY_COVERAGE_BYTES = 8_192;

export type ContextHandoffPreservedField = "summaryText" | "history" | "deliveryOmittedItemIds";

export interface TruncatedDynamicToolOutput {
  readonly truncated: true;
  readonly originalBytes: number;
  readonly maxBytes: number;
  readonly preview: string;
  readonly [key: string]: unknown;
}

function adjustSurrogateBoundary(text: string, endIndex: number): number {
  if (endIndex <= 0 || endIndex >= text.length) {
    return Math.max(0, Math.min(endIndex, text.length));
  }
  const code = text.charCodeAt(endIndex - 1);
  // Avoid splitting a UTF-16 surrogate pair (high surrogate 0xD800..0xDBFF).
  if (code >= 0xd800 && code <= 0xdbff) {
    return endIndex - 1;
  }
  return endIndex;
}

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function fitPrefixToJsonBudget(
  source: string,
  maxBytes: number,
  buildCandidate: (prefix: string) => unknown,
): string {
  if (jsonByteLength(buildCandidate("")) > maxBytes) {
    return "";
  }
  let low = 0;
  let high = Math.min(source.length, maxBytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const safeMid = adjustSurrogateBoundary(source, mid);
    if (safeMid <= low) {
      break;
    }
    if (jsonByteLength(buildCandidate(source.slice(0, safeMid))) <= maxBytes) {
      low = safeMid;
    } else {
      high = mid - 1;
    }
  }
  return source.slice(0, adjustSurrogateBoundary(source, low));
}

function boundJsonStringOutput(output: string, maxBytes: number): string {
  // Fast path avoids allocating a multi-megabyte JSON string for huge inputs.
  if (output.length <= maxBytes && jsonByteLength(output) <= maxBytes) {
    return output;
  }
  const originalBytes = Buffer.byteLength(output, "utf8");
  const suffix = `\n… [output truncated: ${originalBytes} bytes total; persisted max ${maxBytes} bytes]`;
  if (jsonByteLength(suffix) > maxBytes) {
    return fitPrefixToJsonBudget(suffix, maxBytes, (prefix) => prefix);
  }
  const prefix = fitPrefixToJsonBudget(output, maxBytes, (candidate) => `${candidate}${suffix}`);
  return `${prefix}${suffix}`;
}

function truncateUtf8StringWithMarker(text: string, maxBytes: number): string {
  const originalBytes = Buffer.byteLength(text, "utf8");
  if (originalBytes <= maxBytes) {
    return text;
  }
  const suffix = `\n… [truncated: ${originalBytes} bytes total; persisted max ${maxBytes} bytes]`;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (suffixBytes >= maxBytes) {
    // Fallback for tiny test budgets where even the suffix does not fit.
    let low = 0;
    let high = Math.min(suffix.length, maxBytes);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const safeMid = adjustSurrogateBoundary(suffix, mid);
      if (safeMid <= low) break;
      if (Buffer.byteLength(suffix.slice(0, safeMid), "utf8") <= maxBytes) {
        low = safeMid;
      } else {
        high = mid - 1;
      }
    }
    return suffix.slice(0, adjustSurrogateBoundary(suffix, low));
  }
  const prefixBudget = maxBytes - suffixBytes;
  let low = 0;
  let high = Math.min(text.length, prefixBudget);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const safeMid = adjustSurrogateBoundary(text, mid);
    if (safeMid <= low) break;
    if (Buffer.byteLength(text.slice(0, safeMid), "utf8") <= prefixBudget) {
      low = safeMid;
    } else {
      high = mid - 1;
    }
  }
  return `${text.slice(0, adjustSurrogateBoundary(text, low))}${suffix}`;
}

function safeSerializeJson(value: unknown): string {
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? String(value) : encoded;
  } catch {
    return String(value);
  }
}

/**
 * Bounds a `command_execution` `output` string so its persisted JSON-serialized
 * size never exceeds `maxBytes` UTF-8 bytes.
 *
 * - Strings already within `maxBytes` are returned unchanged (exact reference).
 * - Oversized strings retain a UTF-8 / surrogate-pair-safe prefix plus an
 *   explicit byte-count truncation suffix.
 * - Strictly idempotent: running a second time returns the bounded string as-is.
 */
export function boundCommandExecutionOutput(
  output: string,
  maxBytes: number = MAX_COMMAND_EXECUTION_OUTPUT_BYTES,
): string {
  return boundJsonStringOutput(output, maxBytes);
}

/**
 * Bounds a `dynamic_tool` `output` payload so its persisted JSON-serialized size
 * never exceeds `maxBytes` UTF-8 bytes.
 *
 * - Values already within `maxBytes` are returned unchanged (exact reference).
 * - Oversized strings remain strings with an explicit truncation suffix.
 * - Oversized objects/arrays are replaced by a structured truncation envelope
 *   (`{ truncated: true, originalBytes, maxBytes, preview, ... }`) while
 *   preserving compact failure/orchestration metadata (`isError`, thread/task
 *   IDs) recognized by `compactDynamicToolOutput`.
 * - Strictly idempotent: running a second time returns the bounded value as-is.
 */
export function boundDynamicToolOutput(
  output: unknown,
  maxBytes: number = MAX_DYNAMIC_TOOL_OUTPUT_BYTES,
): unknown {
  if (
    output === undefined ||
    output === null ||
    typeof output === "boolean" ||
    typeof output === "number"
  ) {
    return output;
  }

  if (typeof output === "string") {
    return boundJsonStringOutput(output, maxBytes);
  }

  const serialized = safeSerializeJson(output);
  const originalBytes = Buffer.byteLength(serialized, "utf8");
  if (originalBytes <= maxBytes) {
    return output;
  }

  const compactMeta = compactDynamicToolOutput(output);
  const buildEnvelope = (preview: string, includeMeta: boolean): TruncatedDynamicToolOutput => ({
    ...(includeMeta && compactMeta !== undefined ? compactMeta : {}),
    truncated: true,
    originalBytes,
    maxBytes,
    preview,
  });

  const includeMeta = jsonByteLength(buildEnvelope("", true)) <= maxBytes;
  if (!includeMeta && jsonByteLength(buildEnvelope("", false)) > maxBytes) {
    // Only possible for artificially tiny maxBytes in unit tests.
    return fitPrefixToJsonBudget(serialized, maxBytes, (prefix) => prefix);
  }

  const preview = fitPrefixToJsonBudget(serialized, maxBytes, (candidate) =>
    buildEnvelope(candidate, includeMeta),
  );
  return buildEnvelope(preview, includeMeta);
}

export function boundTurnItemPayload(
  item: OrchestrationV2TurnItem,
  maxDynamicToolOutputBytes: number = MAX_DYNAMIC_TOOL_OUTPUT_BYTES,
  maxCommandExecutionOutputBytes: number = MAX_COMMAND_EXECUTION_OUTPUT_BYTES,
): OrchestrationV2TurnItem {
  if (item.type === "dynamic_tool") {
    if (item.output === undefined) {
      return item;
    }
    const bounded = boundDynamicToolOutput(item.output, maxDynamicToolOutputBytes);
    if (Object.is(bounded, item.output)) {
      return item;
    }
    return {
      ...item,
      output: bounded,
    };
  }
  if (item.type === "command_execution") {
    if (item.output === undefined) {
      return item;
    }
    const bounded = boundCommandExecutionOutput(item.output, maxCommandExecutionOutputBytes);
    if (Object.is(bounded, item.output)) {
      return item;
    }
    const indicatesFailure =
      item.outputIndicatesFailure === true ||
      toolOutputIndicatesFailure(item.output.slice(0, MAX_COMMAND_EXECUTION_OUTPUT_BYTES));
    return {
      ...item,
      output: bounded,
      ...(indicatesFailure ? { outputIndicatesFailure: true } : {}),
    };
  }
  return item;
}

/**
 * Deduplicates `omittedItemIds` (keeping the latest position for each ID) and
 * bounds the array to the most recent `maxCount` entries.
 */
export function boundOmittedItemIds(
  ids: ReadonlyArray<TurnItemId> | undefined,
  maxCount: number = MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS,
): ReadonlyArray<TurnItemId> | undefined {
  if (ids === undefined) {
    return undefined;
  }
  if (maxCount <= 0) {
    return [];
  }
  // Walk backwards so we retain the most recent unique IDs in chronological order.
  const seen = new Set<TurnItemId>();
  const reversed: Array<TurnItemId> = [];
  for (let index = ids.length - 1; index >= 0; index -= 1) {
    const id = ids[index];
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    reversed.push(id);
    if (reversed.length >= maxCount) break;
  }
  if (reversed.length === ids.length) {
    return ids;
  }
  reversed.reverse();
  return reversed;
}

export function boundContextHandoffPayload(
  handoff: OrchestrationV2ContextHandoff,
): OrchestrationV2ContextHandoff {
  const nextSummaryText = truncateUtf8StringWithMarker(
    handoff.summaryText,
    MAX_CONTEXT_HANDOFF_SUMMARY_BYTES,
  );

  let nextHistory = handoff.history;
  if (handoff.history !== undefined) {
    const nextCoverage = truncateUtf8StringWithMarker(
      handoff.history.coverage,
      MAX_CONTEXT_HANDOFF_HISTORY_COVERAGE_BYTES,
    );
    const nextOmittedItemIds = boundOmittedItemIds(handoff.history.omittedItemIds);
    if (
      nextCoverage !== handoff.history.coverage ||
      nextOmittedItemIds !== handoff.history.omittedItemIds
    ) {
      nextHistory = {
        ...handoff.history,
        coverage: nextCoverage,
        ...(nextOmittedItemIds === undefined ? {} : { omittedItemIds: nextOmittedItemIds }),
      };
    }
  }

  let nextDelivery = handoff.delivery;
  if (handoff.delivery !== undefined) {
    const nextOmittedItemIds = boundOmittedItemIds(handoff.delivery.omittedItemIds);
    if (nextOmittedItemIds !== handoff.delivery.omittedItemIds) {
      nextDelivery = {
        ...handoff.delivery,
        ...(nextOmittedItemIds === undefined ? {} : { omittedItemIds: nextOmittedItemIds }),
      };
    }
  }

  if (
    nextSummaryText === handoff.summaryText &&
    nextHistory === handoff.history &&
    nextDelivery === handoff.delivery
  ) {
    return handoff;
  }

  return {
    ...handoff,
    summaryText: nextSummaryText,
    ...(nextHistory === undefined ? {} : { history: nextHistory }),
    ...(nextDelivery === undefined ? {} : { delivery: nextDelivery }),
  };
}

function stringArraysEqual(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function historyEqual(
  left: OrchestrationV2ContextHandoff["history"],
  right: OrchestrationV2ContextHandoff["history"],
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  if (
    left.coverage !== right.coverage ||
    left.omittedItems !== right.omittedItems ||
    left.messages.length !== right.messages.length ||
    !stringArraysEqual(left.omittedItemIds, right.omittedItemIds)
  ) {
    return false;
  }
  for (let index = 0; index < left.messages.length; index += 1) {
    const a = left.messages[index];
    const b = right.messages[index];
    if (a === b) continue;
    if (
      a === undefined ||
      b === undefined ||
      a.threadId !== b.threadId ||
      a.providerThreadId !== b.providerThreadId ||
      a.status !== b.status ||
      a.kind !== b.kind ||
      a.itemId !== b.itemId ||
      a.runId !== b.runId ||
      a.runStatus !== b.runStatus ||
      a.role !== b.role ||
      a.text !== b.text
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Reconstructs the full projected `OrchestrationV2ContextHandoff` when an
 * update event elided unchanged fields via `preservedFromPrior`.
 */
export function hydrateContextHandoffFromPrior(
  incoming: OrchestrationV2ContextHandoff,
  existing: OrchestrationV2ContextHandoff | undefined,
): OrchestrationV2ContextHandoff {
  if (incoming.preservedFromPrior === undefined || incoming.preservedFromPrior.length === 0) {
    return incoming;
  }
  const preserved = new Set<ContextHandoffPreservedField>(incoming.preservedFromPrior);
  const { preservedFromPrior: _strip, ...base } = incoming;
  if (existing === undefined) {
    return base;
  }
  const summaryText = preserved.has("summaryText") ? existing.summaryText : base.summaryText;
  const history = preserved.has("history") ? existing.history : base.history;
  const delivery =
    base.delivery !== undefined &&
    preserved.has("deliveryOmittedItemIds") &&
    existing.delivery?.omittedItemIds !== undefined
      ? {
          ...base.delivery,
          omittedItemIds: existing.delivery.omittedItemIds,
        }
      : base.delivery;
  return {
    ...base,
    summaryText,
    ...(history === undefined ? {} : { history }),
    ...(delivery === undefined ? {} : { delivery }),
  };
}

/**
 * Bounds a `context-handoff.updated` payload and strips fields that are
 * unchanged from the already-persisted handoff row (`existing`), recording
 * them in `preservedFromPrior` so replay and projection updates reconstruct
 * the exact same record without re-persisting repeated megabyte payloads.
 */
export function deduplicateContextHandoffAgainstPrior(
  incoming: OrchestrationV2ContextHandoff,
  existing: OrchestrationV2ContextHandoff | undefined,
): {
  readonly persisted: OrchestrationV2ContextHandoff;
  readonly hydrated: OrchestrationV2ContextHandoff;
} {
  const hydrated = boundContextHandoffPayload(hydrateContextHandoffFromPrior(incoming, existing));
  if (existing === undefined) {
    return { persisted: hydrated, hydrated };
  }

  const preserved: Array<ContextHandoffPreservedField> = [];
  if (hydrated.summaryText !== "" && hydrated.summaryText === existing.summaryText) {
    preserved.push("summaryText");
  }
  if (
    hydrated.history !== undefined &&
    existing.history !== undefined &&
    historyEqual(hydrated.history, existing.history)
  ) {
    preserved.push("history");
  }
  if (
    hydrated.delivery?.omittedItemIds !== undefined &&
    hydrated.delivery.omittedItemIds.length > 0 &&
    existing.delivery?.omittedItemIds !== undefined &&
    stringArraysEqual(hydrated.delivery.omittedItemIds, existing.delivery.omittedItemIds)
  ) {
    preserved.push("deliveryOmittedItemIds");
  }

  if (preserved.length === 0) {
    return { persisted: hydrated, hydrated };
  }

  const { history: _droppedHistory, delivery: rawDelivery, ...rest } = hydrated;
  const persistedDelivery =
    rawDelivery === undefined
      ? undefined
      : preserved.includes("deliveryOmittedItemIds")
        ? (() => {
            const { omittedItemIds: _droppedOmitted, ...deliveryRest } = rawDelivery;
            return deliveryRest;
          })()
        : rawDelivery;

  const persisted: OrchestrationV2ContextHandoff = {
    ...rest,
    summaryText: preserved.includes("summaryText") ? "" : hydrated.summaryText,
    ...(!preserved.includes("history") && hydrated.history !== undefined
      ? { history: hydrated.history }
      : {}),
    ...(persistedDelivery === undefined ? {} : { delivery: persistedDelivery }),
    preservedFromPrior: preserved,
  };

  return { persisted, hydrated };
}
