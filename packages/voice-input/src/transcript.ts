export interface TranscriptEvent {
  sessionId: string;
  segmentId: string;
  revision: number;
  text: string;
  final: boolean;
  startMs?: number;
  endMs?: number;
}
export interface TranscriptState {
  sessionId: string;
  committed: readonly TranscriptEvent[];
  active: readonly TranscriptEvent[];
}
export function createTranscriptState(sessionId: string): TranscriptState {
  return { sessionId, committed: [], active: [] };
}
export function transcriptReducer(state: TranscriptState, event: TranscriptEvent): TranscriptState {
  if (
    event.sessionId !== state.sessionId ||
    !event.segmentId ||
    !Number.isSafeInteger(event.revision) ||
    event.revision < 0
  )
    return state;
  if (state.committed.some((s) => s.segmentId === event.segmentId)) return state;
  const previous = state.active.find((s) => s.segmentId === event.segmentId);
  if (
    previous &&
    (event.revision < previous.revision || (event.revision === previous.revision && !event.final))
  )
    return state;
  const active = state.active.filter((s) => s.segmentId !== event.segmentId);
  const segment = { ...event };
  // Preserve first-observed order when timestamps are unavailable.
  if (!event.final) {
    const index = previous ? state.active.indexOf(previous) : active.length;
    active.splice(index, 0, segment);
    return { ...state, active };
  }
  return { ...state, active, committed: [...state.committed, segment].sort(byTime) };
}
function byTime(a: TranscriptEvent, b: TranscriptEvent) {
  return a.startMs !== undefined && b.startMs !== undefined ? a.startMs - b.startMs : 0;
}
export function transcriptText(
  state: TranscriptState,
  options: { includeActive?: boolean } = {},
): string {
  return [...state.committed, ...(options.includeActive === false ? [] : state.active)]
    .sort(byTime)
    .map((s) => s.text.trim())
    .filter(Boolean)
    .join(" ");
}
