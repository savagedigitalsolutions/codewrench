import type { ResponseStreamingMode } from "@t3tools/contracts";
import type { ProviderAdapterV2Event } from "./ProviderAdapter.ts";

// An opening fence may sit at any indentation, since fences inside list
// items are indented past the marker. A closing fence may be indented at most
// three spaces more than its opener. Deeper lines are content in the block.
const MARKDOWN_FENCE_PATTERN = /^( *)(`{3,}|~{3,})/;
// CommonMark blank lines hold only spaces and tabs. Other whitespace, such as
// a no-break space, is paragraph content.
const BLANK_LINE_PATTERN = /^[ \t]*$/;
// A bullet or ordered marker followed by whitespace, at any indentation so
// nested items count. The trailing space is required, so a partial `-` or
// `1.` never matches before the model finishes the marker.
const LIST_ITEM_START_PATTERN = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/;
// A section title: an ATX heading, or a line of only bold text, which models
// often use as a heading.
const SECTION_TITLE_PATTERN = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|\*\*(?:[^*]|\*(?!\*))+\*\*:?$)/;
// An unindented ATX heading ends the paragraph or list above it, even with no
// blank line between them. A bold line would continue the paragraph instead.
const TOP_LEVEL_HEADING_PATTERN = /^#{1,6}(?:[ \t]|$)/;

/**
 * Maximum time `"paragraph"` mode holds back a trailing incomplete paragraph or
 * throttled chunk when no newer streaming update arrives. Flushing after a
 * brief pause keeps the final paragraph visible if a provider stalls before
 * closing the stream or pauses before a long tool call.
 */
export const ASSISTANT_STREAMING_IDLE_FLUSH_MS = 2_500;

/**
 * Splits buffered assistant text at the last blank line, closing code fence,
 * or list item start that is not inside an open fenced code block. `ready` is
 * safe to deliver now because the markdown before it will not change shape as
 * more text arrives. `rest` stays buffered until the next boundary or
 * completion. Only fully terminated lines count, so a trailing partial line
 * never leaks; a list item start is the one lookahead that may sit on the
 * partial line, since tight lists have no blank lines between items and would
 * otherwise land all at once.
 *
 * A section title holds the boundary until a content line follows it, so a
 * title never lands alone and waits above a block that is still streaming.
 */
export function splitBufferedAssistantText(text: string): { ready: string; rest: string } {
  let openFence: { marker: string; indent: number } | null = null;
  let boundary = -1;
  let lineStart = 0;
  let titleAwaitingContent = false;
  for (;;) {
    const newline = text.indexOf("\n", lineStart);
    const line = text
      .slice(lineStart, newline === -1 ? text.length : newline)
      .replace(/[ \t\r]+$/, "");
    if (
      openFence === null &&
      lineStart > 0 &&
      !titleAwaitingContent &&
      LIST_ITEM_START_PATTERN.test(line)
    ) {
      boundary = lineStart;
    }
    if (newline === -1) {
      break;
    }
    const fenceMatch = MARKDOWN_FENCE_PATTERN.exec(line);
    if (fenceMatch) {
      const indent = fenceMatch[1]!.length;
      const marker = fenceMatch[2]!;
      if (openFence === null) {
        openFence = { marker, indent };
        titleAwaitingContent = false;
      } else if (
        marker[0] === openFence.marker[0] &&
        marker.length >= openFence.marker.length &&
        indent <= openFence.indent + 3 &&
        line.length === indent + marker.length
      ) {
        // CommonMark: a closing fence carries no info string.
        openFence = null;
        boundary = newline + 1;
      }
    } else if (openFence === null && BLANK_LINE_PATTERN.test(line) && lineStart > 0) {
      if (!titleAwaitingContent) {
        boundary = newline + 1;
      }
    } else if (openFence === null) {
      if (lineStart > 0 && !titleAwaitingContent && TOP_LEVEL_HEADING_PATTERN.test(line)) {
        boundary = lineStart;
      }
      titleAwaitingContent = SECTION_TITLE_PATTERN.test(line);
    }
    lineStart = newline + 1;
  }
  if (boundary === -1) {
    return { ready: "", rest: text };
  }
  return { ready: text.slice(0, boundary), rest: text.slice(boundary) };
}

function extractStreamableMessage(event: ProviderAdapterV2Event) {
  if (event.type === "message.updated" && event.message.role === "assistant") {
    return event.message;
  }
  if (
    event.type === "turn_item.updated" &&
    (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
  ) {
    return event.turnItem;
  }
  return null;
}

function withStreamedText(event: ProviderAdapterV2Event, text: string): ProviderAdapterV2Event {
  if (event.type === "message.updated") {
    return { ...event, message: { ...event.message, text } };
  }
  if (
    event.type === "turn_item.updated" &&
    (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
  ) {
    return { ...event, turnItem: { ...event.turnItem, text } };
  }
  return event;
}

export interface AssistantStreamingController {
  readonly filter: (event: ProviderAdapterV2Event, now: number) => ProviderAdapterV2Event | null;
  /**
   * Flush buffered trailing text (or throttled chunks) in `"paragraph"` mode
   * after streaming has gone idle. Always returns `[]` in `"turn"` mode.
   */
  readonly flushPending: (now: number) => ReadonlyArray<ProviderAdapterV2Event>;
  readonly hasPending: () => boolean;
  readonly clearPending: () => void;
}

/** Buffer assistant messages and reasoning alike, keeping unfinished markdown out of the read model. */
export function makeAssistantStreamingController(
  mode: ResponseStreamingMode,
): AssistantStreamingController {
  const delivered = new Map<string, { text: string; at: number }>();
  const pending = new Map<string, ProviderAdapterV2Event>();

  const filter = (event: ProviderAdapterV2Event, now: number): ProviderAdapterV2Event | null => {
    if (
      event.type === "node.updated" &&
      event.node.kind === "assistant_message" &&
      event.node.status === "running"
    )
      return null;
    const message = extractStreamableMessage(event);
    if (!message) return event;
    const key = `${event.type}:${message.id}`;
    if (!message.streaming) {
      delivered.delete(key);
      pending.delete(key);
      return event;
    }
    if (mode === "turn") return null;
    const previous = delivered.get(key);
    if (previous && now - previous.at < 400) {
      if (message.text.length > 0 && message.text !== previous.text) {
        pending.set(key, event);
      }
      return null;
    }
    const { ready } = splitBufferedAssistantText(message.text);
    // Keep delivered text monotonic: after an idle flush delivers trailing
    // text past the last markdown boundary, a later chunk before the next
    // boundary must not temporarily shrink the displayed text back to `ready`.
    if (
      !ready ||
      ready === previous?.text ||
      (previous !== undefined && ready.length < previous.text.length)
    ) {
      if (message.text.length > 0 && message.text !== previous?.text) {
        pending.set(key, event);
      }
      return null;
    }
    delivered.set(key, { text: ready, at: now });
    if (ready !== message.text) {
      pending.set(key, event);
    } else {
      pending.delete(key);
    }
    return withStreamedText(event, ready);
  };

  const flushPending = (now: number): ReadonlyArray<ProviderAdapterV2Event> => {
    if (mode === "turn" || pending.size === 0) {
      return [];
    }
    const flushed: Array<ProviderAdapterV2Event> = [];
    for (const [key, event] of pending) {
      const message = extractStreamableMessage(event);
      if (!message) continue;
      const previous = delivered.get(key);
      if (message.text.length > 0 && message.text !== previous?.text) {
        delivered.set(key, { text: message.text, at: now });
        flushed.push(event);
      }
    }
    pending.clear();
    return flushed;
  };

  return {
    filter,
    flushPending,
    hasPending: () => pending.size > 0,
    clearPending: () => {
      pending.clear();
    },
  };
}

/** Buffer assistant messages and reasoning alike, keeping unfinished markdown out of the read model. */
export function makeAssistantStreamingFilter(mode: ResponseStreamingMode) {
  return makeAssistantStreamingController(mode).filter;
}
