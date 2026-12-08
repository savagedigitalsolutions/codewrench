import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import {
  createTranscriptState,
  transcriptReducer,
  transcriptText,
  type TranscriptEvent,
} from "../src/transcript.js";
const event = (values: Partial<TranscriptEvent> = {}): TranscriptEvent => ({
  sessionId: "s",
  segmentId: "a",
  revision: 1,
  text: "hello",
  final: false,
  ...values,
});
NodeTest.test(
  "active revisions dedupe, stale/session events cannot erase text, finals immutable",
  () => {
    let state = transcriptReducer(createTranscriptState("s"), event());
    NodeAssert.equal(transcriptReducer(state, event()), state);
    state = transcriptReducer(state, event({ revision: 2, text: "hello world" }));
    NodeAssert.equal(transcriptReducer(state, event()), state);
    NodeAssert.equal(transcriptReducer(state, event({ sessionId: "old", revision: 99 })), state);
    state = transcriptReducer(state, event({ revision: 2, text: "hello world", final: true }));
    NodeAssert.equal(state.active.length, 0);
    NodeAssert.equal(
      transcriptReducer(state, event({ revision: 30, text: "bad", final: true })),
      state,
    );
    state = transcriptReducer(state, event({ segmentId: "b", text: "next" }));
    NodeAssert.equal(transcriptText(state), "hello world next");
    NodeAssert.equal(transcriptText(state, { includeActive: false }), "hello world");
  },
);
NodeTest.test("timestamp order, silence, separate active segments and invalid revisions", () => {
  let state = createTranscriptState("s");
  state = transcriptReducer(
    state,
    event({ segmentId: "late", startMs: 200, final: true, text: "world" }),
  );
  state = transcriptReducer(state, event({ startMs: 0, final: true }));
  state = transcriptReducer(
    state,
    event({ segmentId: "silent", startMs: 300, final: true, text: "" }),
  );
  NodeAssert.equal(transcriptText(state), "hello world");
  NodeAssert.equal(state.committed.length, 3);
  NodeAssert.equal(transcriptReducer(state, event({ segmentId: "new", revision: NaN })), state);
});
