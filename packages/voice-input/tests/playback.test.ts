import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import {
  claimVoicePlayback,
  pauseAllVoicePlayback,
  registerVoicePlayback,
  playbackKey,
  readPlaybackNumber,
} from "../src/playback.js";
NodeTest.test("claiming playback pauses peers, recording pauses all, unmount unregisters", () => {
  let first = 0;
  let second = 0;
  const a = {
    pause() {
      first++;
    },
  };
  const b = {
    pause() {
      second++;
    },
  };
  const removeA = registerVoicePlayback(a);
  const removeB = registerVoicePlayback(b);
  claimVoicePlayback(b);
  NodeAssert.equal(first, 1);
  NodeAssert.equal(second, 0);
  pauseAllVoicePlayback();
  NodeAssert.equal(first, 2);
  NodeAssert.equal(second, 1);
  removeA();
  pauseAllVoicePlayback();
  NodeAssert.equal(first, 3);
  NodeAssert.equal(second, 2);
  removeB();
});
NodeTest.test(
  "storage scope keys avoid delimiter collisions and malformed positions fall back",
  () => {
    NodeAssert.notEqual(playbackKey("a/b", "c"), playbackKey("a", "b/c"));
    for (const value of ["NaN", "-1", "Infinity"])
      NodeAssert.equal(readPlaybackNumber({ getItem: () => value, setItem() {} }, "key", 0), 0);
  },
);
