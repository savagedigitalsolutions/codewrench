import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { questionAnswerDraftKey, useQuestionAnswerDraftStore } from "./questionAnswerDraftStore";

const ENVIRONMENT = EnvironmentId.make("environment-1");
const THREAD = ThreadId.make("thread-1");
const request = (id: string) => RuntimeRequestId.make(id);
const type = (key: string, text: string) =>
  useQuestionAnswerDraftStore.getState().updateAnswer(key, "question-1", (current) => ({
    ...current,
    customAnswer: text,
  }));
const typed = (key: string) =>
  useQuestionAnswerDraftStore.getState().draftsByRequestKey[key]?.answers["question-1"]
    ?.customAnswer;

describe("questionAnswerDraftStore", () => {
  beforeEach(() => useQuestionAnswerDraftStore.setState({ draftsByRequestKey: {} }));

  it("keeps the typed answer when moving between questions of one request", () => {
    const key = questionAnswerDraftKey(ENVIRONMENT, THREAD, request("request-1"));
    type(key, "Use the blue one");
    useQuestionAnswerDraftStore.getState().setQuestionIndex(key, 1);
    expect(typed(key)).toBe("Use the blue one");
    expect(useQuestionAnswerDraftStore.getState().draftsByRequestKey[key]?.questionIndex).toBe(1);
  });

  it("drops a thread's settled requests and leaves waiting ones and other threads alone", () => {
    const waiting = questionAnswerDraftKey(ENVIRONMENT, THREAD, request("waiting"));
    const settled = questionAnswerDraftKey(ENVIRONMENT, THREAD, request("settled"));
    const otherThread = questionAnswerDraftKey(
      ENVIRONMENT,
      ThreadId.make("thread-10"),
      request("settled"),
    );
    for (const key of [waiting, settled, otherThread]) type(key, "text");

    useQuestionAnswerDraftStore
      .getState()
      .retainThreadRequests(ENVIRONMENT, THREAD, [request("waiting")]);

    expect([waiting, settled, otherThread].map(typed)).toEqual(["text", undefined, "text"]);
  });

  it("forgets only the removed environment's answers", () => {
    const removed = questionAnswerDraftKey(ENVIRONMENT, THREAD, request("request-1"));
    const kept = questionAnswerDraftKey(
      EnvironmentId.make("environment-10"),
      THREAD,
      request("request-1"),
    );
    for (const key of [removed, kept]) type(key, "text");
    useQuestionAnswerDraftStore.getState().clearEnvironment(ENVIRONMENT);
    expect([removed, kept].map(typed)).toEqual([undefined, "text"]);
  });

  it("keeps the answer being edited when many abandoned ones pile up", () => {
    const first = questionAnswerDraftKey(ENVIRONMENT, THREAD, request("first"));
    type(first, "start");
    for (let index = 0; index < 150; index += 1) {
      type(questionAnswerDraftKey(ENVIRONMENT, THREAD, request(`other-${index}`)), "text");
      type(first, `edit ${index}`);
    }
    expect(typed(first)).toBe("edit 149");
    expect(Object.keys(useQuestionAnswerDraftStore.getState().draftsByRequestKey)).toHaveLength(
      100,
    );
  });
});
