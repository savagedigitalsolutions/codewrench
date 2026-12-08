import type { SpeechRange } from "./transcriptAccumulator.ts";

/**
 * The newline-delimited JSON the macOS speech helper (native/mac-speech) prints on stdout.
 * Segment text is a hypothesis within its identified request; startMs/endMs are request-relative. Legacy partial/final text is a
 * recognition hypothesis, never a delta; audio ranges and pauses identify passages.
 */
export interface TranscriptEvent {
  readonly sessionId: string;
  readonly segmentId: string;
  readonly revision: number;
  readonly text: string;
  readonly final: boolean;
  readonly startMs?: number;
  readonly endMs?: number;
}

export type NativeSpeechEvent =
  | { readonly type: "level"; readonly rms: number }
  | ({ readonly type: "segment" } & TranscriptEvent)
  | { readonly type: "ready" }
  | { readonly type: "partial"; readonly text: string; readonly range?: SpeechRange }
  | { readonly type: "final"; readonly text: string; readonly range?: SpeechRange }
  /** About two seconds without speech after some speech. */
  | { readonly type: "silence" }
  | { readonly type: "error"; readonly code: string; readonly message: string };

/** One line of helper output, or null when it is blank, not JSON, or a type this app does not know. */
export function parseNativeSpeechLine(line: string): NativeSpeechEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  switch (record.type) {
    case "level":
      return typeof record.rms === "number" && Number.isFinite(record.rms)
        ? { type: "level", rms: Math.max(0, Math.min(1, record.rms)) }
        : null;
    case "ready":
    case "silence":
      return { type: record.type };
    case "segment":
      if (
        typeof record.sessionId !== "string" ||
        typeof record.segmentId !== "string" ||
        !Number.isSafeInteger(record.revision) ||
        (record.revision as number) < 0 ||
        typeof record.text !== "string" ||
        typeof record.final !== "boolean"
      )
        return null;
      return {
        type: "segment",
        sessionId: record.sessionId,
        segmentId: record.segmentId,
        revision: record.revision as number,
        text: record.text,
        final: record.final,
        ...(typeof record.startMs === "number" &&
        Number.isFinite(record.startMs) &&
        record.startMs >= 0 &&
        typeof record.endMs === "number" &&
        Number.isFinite(record.endMs) &&
        record.endMs > record.startMs
          ? { startMs: record.startMs, endMs: record.endMs }
          : {}),
      };
    case "partial":
    case "final":
      if (typeof record.text !== "string") return null;
      return {
        type: record.type,
        text: record.text,
        ...(typeof record.start === "number" &&
        Number.isFinite(record.start) &&
        record.start >= 0 &&
        typeof record.end === "number" &&
        Number.isFinite(record.end) &&
        record.end > record.start
          ? { range: { start: record.start, end: record.end } }
          : {}),
      };
    case "error":
      return {
        type: "error",
        code: typeof record.code === "string" ? record.code : "unknown",
        message: typeof record.message === "string" ? record.message : "Speech recognition failed.",
      };
    default:
      return null;
  }
}

/** Joins stdout chunks into lines: a line split across chunks is held until it is complete. */
export function createNativeSpeechLineParser() {
  let pending = "";
  const drain = (lines: readonly string[]) =>
    lines.flatMap((line) => {
      const event = parseNativeSpeechLine(line);
      return event ? [event] : [];
    });
  return {
    push(chunk: string): NativeSpeechEvent[] {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      return drain(lines);
    },
    /** The helper ended: a last line with no trailing newline still counts. */
    flush(): NativeSpeechEvent[] {
      const rest = pending;
      pending = "";
      return drain([rest]);
    },
  };
}

export interface NativeSpeechProbe {
  readonly supported: boolean;
  readonly onDevice: boolean;
  readonly locale: string;
  readonly engine: string;
}

/** What `--probe` printed. Anything unreadable counts as unsupported. */
export function parseNativeSpeechProbe(output: string): NativeSpeechProbe | null {
  for (const line of output.split("\n").toReversed()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof value.supported !== "boolean" || typeof value.onDevice !== "boolean") return null;
      return {
        supported: value.supported,
        onDevice: value.onDevice,
        locale: typeof value.locale === "string" ? value.locale : "",
        engine: typeof value.engine === "string" ? value.engine : "",
      };
    } catch {
      return null;
    }
  }
  return null;
}

export const probeAllowsApple = (probe: NativeSpeechProbe | null): boolean =>
  probe !== null && probe.supported && probe.onDevice;
