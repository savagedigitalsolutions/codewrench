// @effect-diagnostics nodeBuiltinImport:off - Effect FileSystem lacks lstat and
// the O_NOFOLLOW and O_NONBLOCK open flags required for private receipts.
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// The private queue written by claude-config/scripts/site_hold_review.py. A receipt
// schedules a recheck only. It cannot satisfy a pr_merged acceptance criterion.
const sitePr =
  /^https:\/\/github\.com\/(example\/(studio-website|marketing-site))\/pull\/([1-9]\d*)$/;
const receipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      repo: Schema.String,
      number: Schema.Number,
      head: Schema.String,
      state: Schema.Literal("waiting"),
      scope: Schema.Literals(["product", "seo", "mixed", "review"]),
      due: Schema.String,
    }),
  ),
  { onExcessProperty: "error" },
);

export const readSiteHold = async (target: string, now: number) => {
  const match = sitePr.exec(target);
  if (!match || !Number.isSafeInteger(Number(match[3]))) return null;
  try {
    const uid = process.getuid?.();
    if (uid === undefined) return null;
    const folder = NodePath.join(NodeOS.homedir(), ".local/state/codewrench/site-holds");
    const dir = await NodeFSP.lstat(folder);
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0) return null;
    const file = await NodeFSP.open(
      NodePath.join(folder, `${match[2]}-${match[3]}.json`),
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.uid !== uid ||
        (stat.mode & 0o077) !== 0 ||
        stat.nlink !== 1 ||
        stat.size > 4096 ||
        stat.mtimeMs > now
      )
        return null;
      const data = receipt(await file.readFile("utf8"));
      if (
        data.repo !== match[1] ||
        data.number !== Number(match[3]) ||
        !/^[0-9a-f]{40}$/.test(data.head) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(data.due)
      )
        return null;

      // Bound the due date from the write, not from each read. Use Eastern calendar
      // days even across a daylight saving change.
      const timeZone = "America/New_York";
      const written = DateTime.makeZonedUnsafe(stat.mtimeMs, { timeZone });
      const due = DateTime.makeZonedUnsafe(data.due, { timeZone, adjustForTimeZone: true });
      const dueAt = DateTime.toEpochMillis(due);
      if (
        DateTime.formatIsoDate(due) !== data.due ||
        dueAt <= now ||
        data.due > DateTime.formatIsoDate(DateTime.add(written, { days: 7 }))
      )
        return null;
      return { target, head: data.head, dueAt };
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
};

const view = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      url: Schema.String,
      state: Schema.Literal("OPEN"),
      mergedAt: Schema.Null,
      isDraft: Schema.Literal(false),
      isCrossRepository: Schema.Literal(false),
      baseRefName: Schema.Literal("main"),
      headRefOid: Schema.String,
      labels: Schema.Array(Schema.Struct({ name: Schema.String })),
      reviewDecision: Schema.Literals(["", "APPROVED"]),
    }),
  ),
);

export const matchesSiteHold = (stdout: string, hold: { target: string; head: string }) => {
  try {
    const pr = view(stdout);
    return (
      pr.url === hold.target &&
      pr.headRefOid === hold.head &&
      pr.labels.every(
        ({ name }) =>
          name === "held:impact-hold" ||
          !/needs.owner|hold|parked|do.not.merge|blocked|hard.stop|agent-running|wip/i.test(name),
      )
    );
  } catch {
    return false;
  }
};
