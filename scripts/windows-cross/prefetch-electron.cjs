// Electron Builder gives each runtime download ten minutes. A cold Windows ZIP can take
// longer on our server. Populate the same @electron/get cache with a longer request deadline;
// its normal upstream checksum verification still runs before the artifact enters the cache.
const { createRequire } = require("node:module");
const path = require("node:path");
const desktopRequire = createRequire(path.join(__dirname, "../../apps/desktop/package.json"));
const builderRequire = createRequire(desktopRequire.resolve("electron-builder"));
const electronGetRequire = createRequire(builderRequire.resolve("app-builder-lib"));
const { downloadArtifact } = electronGetRequire("@electron/get");
const version = desktopRequire("./package.json").dependencies.electron;

console.log(`Caching checksum-verified Electron ${version} for Windows x64`);
downloadArtifact({
  version,
  artifactName: "electron",
  platform: "win32",
  arch: "x64",
  downloadOptions: { timeout: { request: 30 * 60 * 1000 } },
}).then(
  (file) => console.log(`Verified Windows Electron runtime: ${file}`),
  (error) => {
    console.error(error);
    process.exitCode = 1;
  },
);
