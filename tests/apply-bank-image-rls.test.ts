import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { statements } from "../scripts/apply-bank-image-rls.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TABLES = ["BankImage", "BankImageMatch"];
const expected = TABLES.map((t) => `ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY`);

test("apply script enables (not forces) RLS on both bank image tables, with no policies", () => {
    assert.deepEqual(statements, expected);
    for (const sql of statements) assert.doesNotMatch(sql, /FORCE|POLICY/i);
});

test("the Prisma migration carries the same RLS statements as the apply script", () => {
    const sql = readFileSync(
        path.join(root, "prisma", "migrations", "20261203000000_bank_image_rls", "migration.sql"),
        "utf8",
    );
    const body = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    assert.deepEqual(
        body.split(";").map((s) => s.trim()).filter(Boolean),
        expected,
    );
});

test("the prod snapshot records RLS (not forced) on both tables", () => {
    const snap = JSON.parse(readFileSync(path.join(root, "prisma", "prisma-blind-spots.json"), "utf8"));
    for (const name of TABLES) {
        const row = snap.rlsTables.find((r: { name: string }) => r.name === name);
        assert.ok(row, `${name} missing from rlsTables`);
        assert.equal(row.forced, false);
    }
});
