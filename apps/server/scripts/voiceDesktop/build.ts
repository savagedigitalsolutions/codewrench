// @effect-diagnostics nodeBuiltinImport:off - a build step that only calls the packer.
/**
 * Packs `driver.ts` with everything it imports into one `voice-driver.mjs`, for test machines that
 * have Node and nothing else: `node scripts/voiceDesktop/build.ts <folder>`.
 */
import * as NodePath from "node:path";
import { build } from "vite-plus/pack";

const [folder] = process.argv.slice(2);
if (!folder) throw new Error("Say which folder the driver goes to.");

await build({
  config: false,
  entry: { "voice-driver": NodePath.join(import.meta.dirname, "driver.ts") },
  outDir: NodePath.resolve(folder),
  clean: false,
  dts: false,
  format: "esm",
  platform: "node",
  target: "node24",
  treeshake: { moduleSideEffects: false },
  deps: { alwaysBundle: () => true, onlyBundle: false },
  plugins: [
    {
      // The services the driver replaces still bring their imports along, and this one asks for a
      // package as soon as the script starts. No spoken command comes near it.
      name: "without-the-cursor-sdk",
      transform: (code: string, id: string) =>
        id.endsWith("/src/provider/cursorSdk.ts")
          ? code.replaceAll('"@cursor/sdk"', '"node:os"')
          : null,
    },
  ],
});
