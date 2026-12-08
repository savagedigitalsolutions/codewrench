import * as NodeFSP from "node:fs/promises";
await NodeFSP.copyFile(
  new URL("../src/pcm-worklet.js", import.meta.url),
  new URL("../dist/pcm-worklet.js", import.meta.url),
);
