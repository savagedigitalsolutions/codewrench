// @effect-diagnostics nodeBuiltinImport:off - Static test reads the migrations folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { migrationManifest } from "./Migrations.ts";

const MIGRATIONS_DIR = NodePath.join(import.meta.dirname, "Migrations");

/**
 * The migrator only runs ids above the newest one a database has recorded. A gap that is filled
 * later, or two branches that both take the next id, leaves a live database silently without a
 * table (the 85-91 collision on 2026-10-24). So ids must run 1..N with no gaps or repeats, and a
 * branch takes the next free id when it merges.
 */
describe("migration ledger", () => {
  it("numbers migrations 1..N with no gap or repeat", () => {
    const ids = migrationManifest.map(([id]) => id);
    const expected = Array.from({ length: ids.length }, (_, index) => index + 1);
    assert.deepStrictEqual(ids, expected);
  });

  it("has exactly one file per migration, named for it", () => {
    const files = NodeFS.readdirSync(MIGRATIONS_DIR).filter(
      (file) => /^\d{3}_.+\.ts$/.test(file) && !file.endsWith(".test.ts"),
    );
    const registered = migrationManifest.map(
      ([id, name]) => `${String(id).padStart(3, "0")}_${name}.ts`,
    );
    assert.deepStrictEqual([...files].toSorted(), [...registered].toSorted());
  });
});
