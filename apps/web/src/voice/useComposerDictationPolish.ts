import { useEffect, useRef, useState } from "react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useDictationPolish } from "./useDictationPolish";
import { useDictationPolishRequest } from "./useDictationPolishRequest";
import { replacePolishDraft, type PolishDraftRange } from "./polishDraft";
import type { DictationSession } from "../components/workbench/dictationDraft";

/** Keeps the controller scoped to one dictated range; a changed draft invalidates it synchronously. */
export function useComposerDictationPolish(options: {
  accountId: string;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  readDraft: () => string;
  applyDraft: (previous: string, next: string) => boolean;
  onApplied: (base: string, text: string, written: string) => void;
  subscribeDraft: (listener: (text: string) => void) => () => void;
}) {
  const scope = JSON.stringify([options.accountId, options.environmentId, options.threadId]);
  const range = useRef<PolishDraftRange | null>(null);
  const [draft, setDraft] = useState<{
    scope: string;
    sessionId: string;
    raw: string;
    revision: number;
  } | null>(null);
  const activeDraft = draft?.scope === scope ? draft : null;
  const recordingSequence = useRef(0);
  const subscribeDraft = options.subscribeDraft;
  const request = useDictationPolishRequest(options.environmentId);
  const polish = useDictationPolish({
    ...options,
    request,
    sessionId: activeDraft?.sessionId ?? `idle:${scope}`,
    raw: activeDraft?.raw ?? "",
    revision: activeDraft?.revision ?? 0,
    auto: activeDraft !== null,
    onText: (text) => {
      const previous = range.current;
      const next = replacePolishDraft(previous, scope, options.readDraft(), text);
      if (!next || !previous || next.written === previous.written) return;
      // Synchronous store observers must see our expected next value during the editor transaction.
      range.current = next;
      if (!options.applyDraft(previous.written, next.written)) {
        range.current = null;
        polish.reject();
        setDraft(null);
        return;
      }
      options.onApplied(next.base, next.text, next.written);
    },
  });
  const actions = useRef(polish);
  useEffect(() => {
    actions.current = polish;
  });
  useEffect(
    () =>
      subscribeDraft((text) => {
        if (range.current && range.current.written !== text) {
          range.current = null;
          actions.current.reject();
          setDraft(null);
        }
      }),
    [subscribeDraft],
  );
  useEffect(() => {
    range.current = null;
    return () => {
      range.current = null;
      actions.current.reject();
    };
  }, [scope]);
  return {
    polish,
    active: activeDraft !== null,
    record: (session: DictationSession, newRecording: boolean) => {
      const text = session.piece.startsWith("\n") ? session.piece.slice(1) : session.piece;
      const prior = range.current;
      range.current = { scope, written: session.written, base: session.base, text };
      if (!newRecording && prior?.scope === scope && prior.text === text) return;
      polish.reject();
      const sessionId =
        newRecording || !activeDraft
          ? `${scope}:${++recordingSequence.current}`
          : activeDraft.sessionId;
      setDraft((previous) => ({
        scope,
        sessionId,
        raw: text,
        revision: Math.max(previous?.revision ?? -1, polish.snapshot?.revision ?? -1) + 1,
      }));
    },
    clear: () => {
      range.current = null;
      polish.reject();
      setDraft(null);
    },
  };
}
