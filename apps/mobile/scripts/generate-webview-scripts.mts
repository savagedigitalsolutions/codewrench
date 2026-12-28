import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { build, type Plugin } from "vite-plus";

const mobileRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

/** Metro embeds the shared browser transport as a small script in the native WebView. */
export const generateDeviceStreamScript = () =>
  generateWebViewScript({
    entry: "src/features/devices/device-stream.browser.ts",
    name: "T3DeviceStream",
    output: "device-stream",
  });

/** The live view of an agent's computer: noVNC with touch controls. */
export const generateComputerScreenScript = () =>
  generateWebViewScript({
    entry: "src/features/computers/computer-screen.browser.ts",
    name: "T3ComputerScreen",
    output: "computer-screen",
    plugins: [withoutH264Check],
  });

const H264_CHECK = "await _checkWebCodecsH264DecodeSupport()";

/**
 * noVNC waits for a trial H.264 decode while it loads, which a plain script cannot do.
 * Agent computers never send H.264, so the answer is always no.
 */
const withoutH264Check: Plugin = {
  name: "novnc-without-h264-check",
  transform(code, id) {
    if (!id.endsWith("/novnc/core/util/browser.js")) return null;
    if (!code.includes(H264_CHECK)) {
      throw new Error("noVNC's H.264 check has moved. Update withoutH264Check.");
    }
    return { code: code.replace(H264_CHECK, "false"), map: null };
  },
};

async function generateWebViewScript(input: {
  readonly entry: string;
  readonly name: string;
  readonly output: string;
  readonly plugins?: Plugin[];
}) {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    plugins: input.plugins ?? [],
    build: {
      write: false,
      target: "es2022",
      minify: true,
      lib: {
        entry: NodePath.join(mobileRoot, input.entry),
        name: input.name,
        formats: ["iife"],
      },
    },
  });
  const bundles = Array.isArray(result) ? result : [result];
  const chunk = bundles
    .flatMap((bundle) => ("output" in bundle ? bundle.output : []))
    .find((output) => output.type === "chunk");
  if (!chunk) throw new Error(`The ${input.output} build did not emit a script.`);
  const root = NodePath.join(mobileRoot, ".generated", input.output);
  await NodeFSP.mkdir(root, { recursive: true });
  for (const [name, contents] of [
    ["index.js", `module.exports = ${JSON.stringify(chunk.code)};\n`],
    ["package.json", '{"main":"index.js"}\n'],
  ] as const) {
    const destination = NodePath.join(root, name);
    const previous = await NodeFSP.readFile(destination, "utf8").catch(() => null);
    if (previous !== contents) await NodeFSP.writeFile(destination, contents);
  }
}
