#!/usr/bin/env node
// After the Mac workflow staples the DMG (which changes its bytes), make its blockmap again with
// electron-builder's own blockmap code and point latest-mac.yml's DMG entry at the new bytes.
// The ZIP and its entry are untouched: electron-builder made them from the stapled app.
//
//   node scripts/codewrench-mac-ci-refresh.mjs <artifact-dir> <version>
//
// codewrench-mac-publish.py then checks every hash and blockmap against the final bytes.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const [directory, version] = process.argv.slice(2);
if (!directory || !/^\d+\.\d+\.\d+-preview\.\d{8}\.\d+$/.test(version ?? "")) {
  console.error("Usage: codewrench-mac-ci-refresh.mjs <artifact-dir> <0.0.45-preview.YYYYMMDD.N>");
  process.exit(2);
}

const repo = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
// app-builder-lib is electron-builder's own dependency, so resolve it from there.
const fromDesktop = NodeModule.createRequire(NodePath.join(repo, "apps/desktop/package.json"));
const fromBuilder = NodeModule.createRequire(fromDesktop.resolve("electron-builder/package.json"));
const builderLib = NodePath.dirname(fromBuilder.resolve("app-builder-lib/package.json"));
const { buildBlockMap } = fromBuilder(
  NodePath.join(builderLib, "out/targets/blockmap/blockmap.js"),
);

const dmgName = `CodeWrench-${version}-arm64.dmg`;
const dmg = NodePath.join(directory, dmgName);
await buildBlockMap(dmg, "gzip", `${dmg}.blockmap`);
const bytes = NodeFS.readFileSync(dmg);
const sha512 = NodeCrypto.createHash("sha512").update(bytes).digest("base64");

// Only the bounded format electron-builder writes: "  - url: X" then "    sha512:" and "    size:".
const manifestPath = NodePath.join(directory, "latest-mac.yml");
const lines = NodeFS.readFileSync(manifestPath, "utf8").split("\n");
const at = lines.indexOf(`  - url: ${dmgName}`);
if (at < 0) throw new Error(`latest-mac.yml has no entry for ${dmgName}`);
let replaced = 0;
for (let index = at + 1; index < lines.length && lines[index].startsWith("    "); index += 1) {
  if (lines[index].startsWith("    sha512: ")) {
    lines[index] = `    sha512: ${sha512}`;
    replaced += 1;
  } else if (lines[index].startsWith("    size: ")) {
    lines[index] = `    size: ${bytes.length}`;
    replaced += 1;
  }
}
if (replaced !== 2) throw new Error(`latest-mac.yml's ${dmgName} entry lacks sha512 or size`);
NodeFS.writeFileSync(manifestPath, lines.join("\n"));
console.log(`Refreshed ${dmgName}: ${bytes.length} bytes, new blockmap and latest-mac.yml entry.`);
