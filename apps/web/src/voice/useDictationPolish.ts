import { useEffect, useRef, useState } from "react";
import type {
  DictationPolishInput,
  DictationPolishMode,
  DictationPolishResult,
  ThreadId,
} from "@t3tools/contracts";

import { createPolishController, type PolishSnapshot } from "@codewrench/voice-input/source";
export type { PolishSnapshot } from "@codewrench/voice-input/source";
type HostPolishController = ReturnType<typeof createPolishController>;

export function polishModeStorageKey(accountId: string, environmentId: string) {
  return `codewrench:dictation-mode:${JSON.stringify([accountId, environmentId])}`;
}
export function readPolishMode(
  storage: Pick<Storage, "getItem"> | undefined,
  key: string,
): DictationPolishMode {
  try {
    const value = storage?.getItem(key);
    return value === "cleanup" || value === "polished" ? value : "verbatim";
  } catch {
    return "verbatim";
  }
}
export function useDictationPolish(options: {
  accountId: string;
  environmentId: string;
  threadId: ThreadId;
  sessionId: string;
  raw: string;
  revision: number;
  request: (input: DictationPolishInput, signal: AbortSignal) => Promise<DictationPolishResult>;
  onText: (text: string) => void;
  auto?: boolean;
}) {
  const current = useRef(options);
  useEffect(() => {
    current.current = options;
  });
  const controller = useRef<HostPolishController | null>(null);
  const [snapshot, setSnapshot] = useState<PolishSnapshot | null>(null);
  const key = polishModeStorageKey(options.accountId, options.environmentId);
  useEffect(() => {
    let active = true;
    let initialized = false;
    let lastText = current.current.raw;
    const instance = createPolishController({
      sessionId: options.sessionId,
      request: async (input) => {
        const result = await current.current.request(
          {
            threadId: options.threadId,
            text: input.text,
            mode: input.mode,
            revision: input.revision,
          },
          input.signal,
        );
        return {
          suggestion: result.status === "ready" ? result.text : null,
          requiresAcceptance: result.requiresAcceptance,
          revision: result.revision,
          sessionId: options.sessionId,
          rawText: input.rawText,
          guardReasons: result.reasons,
          status: result.status === "ready" ? "suggestion" : result.status,
        };
      },
      onChange: (next) => {
        if (!active || !initialized) return;
        setSnapshot(next);
        if (next.text !== lastText) {
          lastText = next.text;
          current.current.onText(next.text);
        }
      },
    });
    controller.current = instance;
    instance.setMode(
      readPolishMode(typeof localStorage === "undefined" ? undefined : localStorage, key),
    );
    instance.setRaw(current.current.raw, current.current.revision);
    initialized = true;
    setSnapshot(instance.getSnapshot());
    return () => {
      active = false;
      instance.dispose();
      controller.current = null;
    };
  }, [key, options.threadId, options.sessionId]);
  useEffect(() => {
    controller.current?.setRaw(options.raw, options.revision);
  }, [options.raw, options.revision]);
  const autoAttempt = useRef<string | null>(null);
  const mode = snapshot?.mode;
  useEffect(() => {
    if (!options.auto || mode === "verbatim") return;
    const tick = () => {
      const instance = controller.current;
      if (!instance) return;
      const value = instance.getSnapshot();
      const revisionKey = `${options.sessionId}:${value.mode}:${options.revision}`;
      if (
        value.busy ||
        value.mode === "verbatim" ||
        !value.raw.trim() ||
        autoAttempt.current === revisionKey
      )
        return;
      void instance.polish();
      // A refused start (cooldown) is tried on the next tick; a failed request is not retried.
      if (instance.getSnapshot().busy) autoAttempt.current = revisionKey;
    };
    tick();
    const timer = setInterval(tick, 5000);
    return () => clearInterval(timer);
  }, [options.auto, options.revision, options.sessionId, mode]);
  return {
    snapshot,
    setMode: (mode: DictationPolishMode) => {
      controller.current?.setMode(mode);
      try {
        localStorage.setItem(key, mode);
      } catch {
        /* Private browsing still keeps this session's choice. */
      }
    },
    polish: () => controller.current?.polish(),
    manualEdit: (text: string) => controller.current?.manualEdit(text),
    undo: () => controller.current?.undo(),
    accept: () => controller.current?.accept(),
    reject: () => controller.current?.reject(),
  };
}
