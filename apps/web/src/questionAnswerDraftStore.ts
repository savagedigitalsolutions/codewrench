import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { createDeferredStorage, resolveStorage } from "./lib/storage";
import type { PendingUserInputDraftAnswer } from "./pendingUserInput";

/**
 * The unsent answer to one agent question request. Attachments live in the
 * composer draft store; only the typed text and chosen options are kept here.
 */
export interface QuestionAnswerDraft {
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
}

/** Requests answered on another device are only dropped when their thread opens, so cap the rest. */
const MAX_DRAFTS = 100;

const EMPTY_DRAFT: QuestionAnswerDraft = { answers: {}, questionIndex: 0 };

interface QuestionAnswerDraftState {
  draftsByRequestKey: Record<string, QuestionAnswerDraft>;
  updateAnswer: (
    requestKey: string,
    questionId: string,
    update: (current: PendingUserInputDraftAnswer | undefined) => PendingUserInputDraftAnswer,
  ) => void;
  setQuestionIndex: (requestKey: string, questionIndex: number) => void;
  /** Drop drafts for this thread's requests that no longer wait for an answer. */
  retainThreadRequests: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    pendingRequestIds: ReadonlyArray<RuntimeRequestId>,
  ) => void;
  clearEnvironment: (environmentId: EnvironmentId) => void;
}

function threadKeyPrefix(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${JSON.stringify([environmentId, threadId]).slice(0, -1)},`;
}

export function questionAnswerDraftKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
): string {
  return JSON.stringify([environmentId, threadId, requestId]);
}

function writeDraft(
  drafts: Record<string, QuestionAnswerDraft>,
  requestKey: string,
  draft: QuestionAnswerDraft,
): Record<string, QuestionAnswerDraft> {
  // Rewriting moves the request to the end, so the cap drops the least recently edited.
  const { [requestKey]: _previous, ...others } = drafts;
  return Object.fromEntries([...Object.entries(others).slice(1 - MAX_DRAFTS), [requestKey, draft]]);
}

function omitDrafts(
  drafts: Record<string, QuestionAnswerDraft>,
  shouldOmit: (requestKey: string) => boolean,
): Record<string, QuestionAnswerDraft> {
  const kept = Object.entries(drafts).filter(([key]) => !shouldOmit(key));
  return kept.length === Object.keys(drafts).length ? drafts : Object.fromEntries(kept);
}

// Typing writes on every keystroke, so batch the disk writes as message drafts do.
const deferredStorage = createDeferredStorage<string>(
  resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
  (value) => value,
);

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", () => deferredStorage.flush());
}

export const useQuestionAnswerDraftStore = create<QuestionAnswerDraftState>()(
  persist(
    (set) => ({
      draftsByRequestKey: {},
      updateAnswer: (requestKey, questionId, update) =>
        set((state) => {
          const draft = state.draftsByRequestKey[requestKey] ?? EMPTY_DRAFT;
          return {
            draftsByRequestKey: writeDraft(state.draftsByRequestKey, requestKey, {
              ...draft,
              answers: { ...draft.answers, [questionId]: update(draft.answers[questionId]) },
            }),
          };
        }),
      setQuestionIndex: (requestKey, questionIndex) =>
        set((state) => ({
          draftsByRequestKey: writeDraft(state.draftsByRequestKey, requestKey, {
            ...(state.draftsByRequestKey[requestKey] ?? EMPTY_DRAFT),
            questionIndex,
          }),
        })),
      retainThreadRequests: (environmentId, threadId, pendingRequestIds) =>
        set((state) => {
          const prefix = threadKeyPrefix(environmentId, threadId);
          const retained = new Set(
            pendingRequestIds.map((requestId) =>
              questionAnswerDraftKey(environmentId, threadId, requestId),
            ),
          );
          const next = omitDrafts(
            state.draftsByRequestKey,
            (key) => key.startsWith(prefix) && !retained.has(key),
          );
          return next === state.draftsByRequestKey ? state : { draftsByRequestKey: next };
        }),
      clearEnvironment: (environmentId) =>
        set((state) => {
          const prefix = `[${JSON.stringify(environmentId)},`;
          const next = omitDrafts(state.draftsByRequestKey, (key) => key.startsWith(prefix));
          return next === state.draftsByRequestKey ? state : { draftsByRequestKey: next };
        }),
    }),
    {
      name: "t3code:question-answer-drafts:v1",
      version: 1,
      storage: createJSONStorage(() => deferredStorage),
      partialize: (state) => ({ draftsByRequestKey: state.draftsByRequestKey }),
    },
  ),
);

// Each window saves its whole list, so pick up what another window saved before writing over it.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key === useQuestionAnswerDraftStore.persist.getOptions().name) {
      void useQuestionAnswerDraftStore.persist.rehydrate();
    }
  });
}
