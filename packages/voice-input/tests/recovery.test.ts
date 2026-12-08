import "fake-indexeddb/auto";
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import { createVoiceRecovery, RecoveryError, type VoiceDraft } from "../src/recovery.js";
import { createTranscriptState, transcriptReducer } from "../src/transcript.js";
const scope = { accountId: "a", environmentId: "e", conversationId: "c" };
function draft(revision = 0): VoiceDraft {
  return {
    sessionId: "s",
    text: "hello",
    revision,
    updatedAt: 1,
    transcript: transcriptReducer(createTranscriptState("s"), {
      sessionId: "s",
      segmentId: "one",
      revision: 1,
      text: "hello",
      final: true,
    }),
  };
}
NodeTest.test(
  "reload preserves committed draft/audio; stale writes and duplicate chunks cannot overwrite",
  async () => {
    const indexedDB = new IDBFactory();
    const first = createVoiceRecovery(scope, { indexedDB });
    await first.saveDraft(draft());
    await first.appendChunk("s", 1, new Blob(["original"]));
    NodeAssert.equal(await first.appendChunk("s", 1, new Blob(["replacement"])), false);
    first.close();
    const second = createVoiceRecovery(scope, { indexedDB });
    NodeAssert.equal((await second.readDraft())?.text, "hello");
    NodeAssert.equal(await (await second.readChunks("s"))[0]!.blob.text(), "original");
    NodeAssert.equal(await second.saveDraft({ ...draft(), text: "stale" }), false);
    await second.saveDraft({
      ...draft(1),
      transcript: createTranscriptState("s"),
      text: "manual edit",
    });
    const saved = await second.readDraft();
    NodeAssert.equal(saved?.text, "manual edit");
    NodeAssert.equal(saved?.transcript.committed.length, 1);
    NodeAssert.equal(
      await second.saveDraft({
        ...draft(2),
        sessionId: "new",
        transcript: createTranscriptState("new"),
      }),
      false,
    );
    await second.clear();
    NodeAssert.equal(await second.readDraft(), undefined);
    NodeAssert.deepEqual(await second.readChunks("s"), []);
    second.close();
  },
);
NodeTest.test(
  "account/environment/conversation scope remains isolated even with delimiter-like identities",
  async () => {
    const indexedDB = new IDBFactory();
    const stores = [
      scope,
      { ...scope, accountId: "other" },
      { ...scope, environmentId: "other" },
      { ...scope, conversationId: "other" },
      { accountId: "a/e", environmentId: "c", conversationId: "" },
    ].map((value) => createVoiceRecovery(value, { indexedDB }));
    await Promise.all(stores.map((store, i) => store.saveDraft({ ...draft(), text: String(i) })));
    await stores[0]!.clear();
    for (let i = 1; i < stores.length; i++)
      NodeAssert.equal((await stores[i]!.readDraft())?.text, String(i));
    stores.forEach((store) => store.close());
  },
);
NodeTest.test("quota failures reject and notify without deleting an existing draft", async () => {
  const indexedDB = new IDBFactory();
  const errors: RecoveryError[] = [];
  const store = createVoiceRecovery(scope, { indexedDB, onError: (error) => errors.push(error) });
  await store.saveDraft(draft());
  const broken = createVoiceRecovery(scope, {
    indexedDB: {
      open() {
        throw new DOMException("full", "QuotaExceededError");
      },
    } as unknown as IDBFactory,
    onError: (error) => errors.push(error),
  });
  await NodeAssert.rejects(
    broken.saveDraft(draft(2)),
    (error: RecoveryError) => error.code === "quota",
  );
  NodeAssert.equal(errors[0]?.code, "quota");
  NodeAssert.equal((await store.readDraft())?.text, "hello");
  store.close();
  broken.close();
});

NodeTest.test(
  "chunk reads are bounded, session isolated and paginate without repeats",
  async () => {
    const indexedDB = new IDBFactory();
    const store = createVoiceRecovery(scope, { indexedDB });
    await Promise.all(
      Array.from({ length: 260 }, (_, sequence) =>
        store.appendChunk("s", sequence, new Blob([String(sequence)])),
      ),
    );
    await store.appendChunk("other", 0, new Blob(["other session"]));
    const first = await store.readChunks("s");
    NodeAssert.equal(first.length, 128);
    NodeAssert.equal(first[0]?.sequence, 0);
    NodeAssert.equal(first.at(-1)?.sequence, 127);
    const next = await store.readChunks("s", { afterSequence: 127, limit: 128 });
    NodeAssert.equal(next.length, 128);
    NodeAssert.equal(next[0]?.sequence, 128);
    const tail = await store.readChunks("s", { afterSequence: 255, limit: 128 });
    NodeAssert.deepEqual(
      tail.map((chunk) => chunk.sequence),
      [256, 257, 258, 259],
    );
    NodeAssert.equal((await store.readChunks("s", { afterSequence: 259 })).length, 0);
    NodeAssert.equal((await store.readChunks("other"))[0]?.sequence, 0);
    await NodeAssert.rejects(store.readChunks("s", { limit: 0 }));
    store.close();
  },
);
