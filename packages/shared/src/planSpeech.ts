/** Build spoken text without changing the plan displayed or saved by the client. */
export function planSpeechText(markdown: string): string {
  let fence: string | null = null;
  return markdown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker && (fence === null || marker.startsWith(fence))) {
        fence = fence === null ? marker : null;
        return "";
      }
      if (fence !== null) return line;
      if (/^\s*(?:[-*_]\s*){3,}$/.test(line) || /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/.test(line))
        return "";
      return line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/\s+#+\s*$/, "")
        .replace(/^\s*>\s?/, "")
        .replace(/^\s*(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/, "")
        .replace(/!?\[([^\]]+)\]\([^\n]*?\)/g, "$1")
        .replace(/`+([^`]+)`+/g, "$1")
        .replace(/(\*\*|__|~~)(\S[\s\S]*?\S|\S)\1/g, "$2")
        .replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|[.,!?;:]|$)/g, "$1$2");
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Short, ordered utterances keep long plans within platform speech limits. */
export function planSpeechChunks(markdown: string, limit = 600): ReadonlyArray<string> {
  if (!Number.isInteger(limit) || limit < 2)
    throw new Error("Speech chunk limit must be at least 2.");
  let text = planSpeechText(markdown).replace(/\s+/g, " ").trim();
  const chunks: string[] = [];
  while (text.length > limit) {
    let end = text.lastIndexOf(" ", limit);
    if (end < limit / 2) end = limit;
    // A hard split must not cut a supplementary Unicode character in half.
    const next = text.charCodeAt(end);
    if (next >= 0xdc00 && next <= 0xdfff) end--;
    chunks.push(text.slice(0, end));
    text = text.slice(end).trimStart();
  }
  if (text) chunks.push(text);
  return chunks;
}

export interface PlanSpeechDriver {
  speak: (
    text: string,
    callbacks: { onDone: () => void; onError: (error: unknown) => void },
  ) => void;
  stop: () => void | Promise<void>;
}

const IDLE = { ownerId: null, status: "idle", error: null } as const;
export type PlanSpeechState = {
  readonly ownerId: string | null;
  readonly status: "idle" | "speaking" | "error";
  readonly error: string | null;
};

/** One reader per client. A new plan replaces playback, never queues behind it. */
export function createPlanSpeechController(driver: PlanSpeechDriver) {
  let generation = 0;
  let state: PlanSpeechState = IDLE;
  const listeners = new Set<() => void>();
  const publish = (next: PlanSpeechState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => state,
    getServerSnapshot: () => IDLE,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop: (ownerId: string) => {
      if (state.ownerId !== ownerId) return;
      const current = ++generation;
      const failed = (error: unknown) => {
        if (generation === current)
          publish({
            ownerId,
            status: "error",
            error: error instanceof Error ? error.message : "Could not stop reading.",
          });
      };
      try {
        const stopped = driver.stop();
        publish(IDLE);
        if (stopped) void stopped.catch(failed);
      } catch (error) {
        failed(error);
      }
    },
    start: (ownerId: string, markdown: string) => {
      const current = ++generation;
      const chunks = planSpeechChunks(markdown);
      const fail = (error: unknown) => {
        if (generation !== current) return;
        generation++;
        publish({
          ownerId,
          status: "error",
          error: error instanceof Error ? error.message : "Could not read this plan aloud.",
        });
        try {
          const stopped = driver.stop();
          if (stopped) void stopped.catch(() => undefined);
        } catch {
          /* Preserve the original playback error. */
        }
      };
      const next = (index: number): void => {
        if (generation !== current) return;
        const chunk = chunks[index];
        if (chunk === undefined) {
          publish(IDLE);
          return;
        }
        try {
          driver.speak(chunk, { onDone: () => next(index + 1), onError: fail });
        } catch (error) {
          fail(error);
        }
      };
      publish({ ownerId, status: "speaking", error: null });
      try {
        const stopped = driver.stop();
        if (stopped) void stopped.then(() => next(0), fail);
        else next(0);
      } catch (error) {
        fail(error);
      }
    },
  };
}
