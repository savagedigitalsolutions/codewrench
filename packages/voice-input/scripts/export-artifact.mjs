import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const output = NodePath.resolve(process.argv[2] ?? NodePath.resolve(root, "artifacts"));
await NodeFSP.mkdir(output, { recursive: true });
NodeChildProcess.execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
const packed = JSON.parse(
  NodeChildProcess.execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--workspaces=false", "--json", "--pack-destination", output],
    { cwd: root, encoding: "utf8" },
  ),
)[0];
const bytes = await NodeFSP.readFile(NodePath.resolve(output, packed.filename));
const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const pin = {
  name: packed.name,
  version: packed.version,
  filename: packed.filename,
  sha256,
  integrity: packed.integrity,
};
await NodeFSP.writeFile(
  NodePath.resolve(output, `${packed.filename}.sha256`),
  `${sha256}  ${packed.filename}\n`,
);
await NodeFSP.writeFile(
  NodePath.resolve(output, "voice-input-artifact.json"),
  JSON.stringify(pin, null, 2) + "\n",
);
console.log(JSON.stringify({ ...pin, path: NodePath.resolve(output, packed.filename) }, null, 2));
