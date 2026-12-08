export type PolishMode = "verbatim" | "cleanup" | "polished";
export interface PolishResult {
  suggestion: string | null;
  requiresAcceptance: boolean;
  sessionId?: string;
  revision?: number;
  rawText?: string;
  guardReasons?: readonly string[];
  status?: "unchanged" | "suggestion" | "guarded" | "unavailable";
}
export interface PolishSnapshot {
  raw: string;
  text: string;
  revision: number;
  mode: PolishMode;
  busy: boolean;
  error: Error | null;
  suggestion: string | null;
  requiresAcceptance: boolean;
  guardReasons: readonly string[];
}
export interface PolishRequest {
  text: string;
  rawText: string;
  sessionId?: string;
  mode: PolishMode;
  revision: number;
  signal: AbortSignal;
}
export function createPolishController(options: {
  sessionId?: string;
  request: (request: PolishRequest) => Promise<PolishResult>;
  onChange?: (snapshot: PolishSnapshot) => void;
  now?: () => number;
}) {
  let state: PolishSnapshot = {
    raw: "",
    text: "",
    revision: -1,
    mode: "verbatim",
    busy: false,
    error: null,
    suggestion: null,
    requiresAcceptance: false,
    guardReasons: [],
  };
  let generation = 0;
  let lastStart = -Infinity;
  let disposed = false;
  let controller: AbortController | undefined;
  const snapshot = () => ({ ...state, guardReasons: [...state.guardReasons] });
  const publish = () => {
    if (!disposed) options.onChange?.(snapshot());
  };
  const invalidate = () => {
    generation++;
    controller?.abort();
    state = { ...state, suggestion: null, requiresAcceptance: false, guardReasons: [] };
  };
  return {
    getSnapshot: snapshot,
    setRaw(text: string, revision: number) {
      if (disposed || !Number.isSafeInteger(revision) || revision < 0 || revision <= state.revision)
        return;
      invalidate();
      state = { ...state, raw: text, text, revision, error: null };
      publish();
    },
    manualEdit(text: string) {
      if (disposed) return;
      invalidate();
      state = { ...state, text, revision: state.revision + 1 };
      publish();
    },
    setMode(mode: PolishMode) {
      if (disposed || state.mode === mode) return;
      invalidate();
      state = { ...state, mode };
      publish();
    },
    undo() {
      if (disposed) return;
      invalidate();
      state = { ...state, text: state.raw, revision: state.revision + 1, error: null };
      publish();
    },
    accept(): boolean {
      if (disposed || state.suggestion === null) return false;
      const text = state.suggestion;
      invalidate();
      state = { ...state, text, revision: state.revision + 1 };
      publish();
      return true;
    },
    reject() {
      if (!disposed) {
        invalidate();
        publish();
      }
    },
    async polish(): Promise<boolean> {
      const now = (options.now ?? (() => performance.now()))();
      if (
        disposed ||
        state.busy ||
        state.mode === "verbatim" ||
        !state.text.trim() ||
        now - lastStart < 5000
      )
        return false;
      lastStart = now;
      const ticket = generation;
      const revision = state.revision;
      const text = state.text;
      const mode = state.mode;
      const abort = new AbortController();
      controller = abort;
      state = { ...state, busy: true, error: null, suggestion: null, requiresAcceptance: false };
      publish();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abort.abort();
            reject(new Error("Polish request timed out"));
          }, 5000);
        });
        const result = await Promise.race([
          Promise.resolve().then(() =>
            options.request({
              text,
              rawText: text,
              ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
              mode,
              revision,
              signal: abort.signal,
            }),
          ),
          timeout,
        ]);
        if (
          disposed ||
          ticket !== generation ||
          revision !== state.revision ||
          abort.signal.aborted
        )
          return false;
        if (
          (result.sessionId !== undefined && result.sessionId !== options.sessionId) ||
          (result.revision !== undefined && result.revision !== revision) ||
          (result.rawText !== undefined && result.rawText !== text)
        )
          return false;
        if (result.status === "unavailable" || result.suggestion === null) {
          state = { ...state, guardReasons: result.guardReasons ?? [] };
          return false;
        }
        if (
          result.status === "guarded" ||
          result.requiresAcceptance ||
          (result.guardReasons?.length ?? 0) > 0
        ) {
          state = {
            ...state,
            suggestion: result.suggestion,
            requiresAcceptance: true,
            guardReasons: result.guardReasons ?? [],
          };
        } else {
          state = { ...state, text: result.suggestion, revision: revision + 1 };
        }
        return true;
      } catch (error) {
        if (!disposed && ticket === generation)
          state = { ...state, error: error instanceof Error ? error : new Error(String(error)) };
        return false;
      } finally {
        clearTimeout(timer);
        controller = undefined;
        state = { ...state, busy: false };
        publish();
      }
    },
    dispose() {
      disposed = true;
      invalidate();
    },
  };
}
