// @effect-diagnostics nodeBuiltinImport:off - Effect FileSystem lacks lstat and O_NOFOLLOW.
import { NonNegativeInt } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** A date and time with its zone, as the runner writes it. */
export const checkedAt = Schema.String.check(
  Schema.isPattern(
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/,
  ),
);
const count = Schema.NullOr(NonNegativeInt);
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      day: Schema.String,
      checkedAt,
      open: count,
      due: count,
      experiments: count,
      released: count,
      recovered: count,
    }),
  ),
  { onExcessProperty: "error" },
);

const labels = {
  open: "Open Proposals",
  due: "Reviews Due",
  experiments: "Experiments",
  released: "Production-Verified Shipments",
  recovered: "Recovered Items Yesterday",
} as const;

/**
 * One file the local runner wrote for this server, or null when anything about it is not as the
 * runner leaves it. `ownerOnly` also refuses a file others on this machine could read.
 */
export const readPrivateSnapshot = async (
  name: "digest.json" | "admission.json" | "voice-facts.json",
  { maxBytes = 2048, ownerOnly = false } = {},
) => {
  try {
    const uid = process.getuid?.();
    if (uid === undefined) return null;
    const org = NodePath.join(NodeOS.homedir(), ".config");
    const dir = NodePath.join(org, "director5");
    for (const path of [org, dir]) {
      const stat = await NodeFSP.lstat(path);
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022) !== 0) return null;
    }
    const file = await NodeFSP.open(
      NodePath.join(dir, name),
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.uid !== uid ||
        stat.nlink !== 1 ||
        (stat.mode & (ownerOnly ? 0o077 : 0o022)) !== 0 ||
        stat.size > maxBytes
      )
        return null;
      const buffer = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== stat.size) return null;
      return buffer.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
};

/** Only fixed labels and counts from the local briefing may enter the shared digest. */
export const readDirectorDigest = async (day: string, now: number) => {
  try {
    const raw = await readPrivateSnapshot("digest.json");
    if (raw === null) return null;
    const data = decode(raw);
    const stampDay = data.checkedAt.slice(0, 10);
    if (data.day !== day || DateTime.formatIsoDate(DateTime.makeUnsafe(stampDay)) !== stampDay)
      return null;
    const age = now - DateTime.toEpochMillis(DateTime.makeUnsafe(data.checkedAt));
    if (age < 0 || age > 90 * 60_000) return null;
    const parts = (Object.keys(labels) as Array<keyof typeof labels>).flatMap((key) =>
      data[key] === null ? [] : [`${labels[key]} ${data[key]}`],
    );
    return parts.length === 0
      ? null
      : `${parts.join(" · ")}\nPrivate Briefing — Acme Ops & Marketing / Director-5/Briefing.md`;
  } catch {
    return null;
  }
};

const decodeAdmission = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ checkedAt, busy: Schema.NullOr(Schema.Boolean) })),
  { onExcessProperty: "error" },
);

/** A recent local load sample may defer optional work. It cannot name or authorize a provider. */
export const directorLocalBusy = async (now: number) => {
  try {
    const raw = await readPrivateSnapshot("admission.json");
    if (raw === null) return false;
    const data = decodeAdmission(raw);
    const age = now - DateTime.toEpochMillis(DateTime.makeUnsafe(data.checkedAt));
    return data.busy === true && age >= 0 && age <= 6 * 60_000;
  } catch {
    return false;
  }
};
