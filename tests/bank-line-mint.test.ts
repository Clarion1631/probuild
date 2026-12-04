import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { registerRowToIngestLine } from "../src/lib/bank-register-pull";
import {
    BANK_LINE_IDENTITY_LOCK,
    POSSIBLE_TWIN_DAYS,
    QBO_MINT_MIN_AGE_DAYS,
    bankLineIdentityPayee,
    bankLineIdentityKey,
    parseMintFloor,
    planQboMint,
    planStatementAdoption,
    type ExistingBankLine,
    type MintCandidateObservation,
    type StatementLineForAdoption,
} from "../src/lib/bank-line-mint";

/**
 * The property that matters is CONVERGENCE: whichever source arrives first, the
 * two must end on ONE canonical line, and re-running either must change
 * nothing. Both orders are tested, plus the re-runs.
 */

const NOW = new Date("2026-08-20T09:00:00Z");
const ACCOUNT = "WTB-0723";
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const obs = (over: Partial<MintCandidateObservation> = {}): MintCandidateObservation => ({
    id: "obs-1",
    account: ACCOUNT,
    postedDate: "2026-08-16",
    amountCents: -12_345,
    rawDescriptor: "LOWES #02516 POS DEB C#8516",
    normalizedPayee: "LOWES #02516",
    checkNumber: null,
    // The DEFAULT is cleared, so every test written before the clearance gate
    // keeps testing what it was written to test — identity, cardinality,
    // idempotency — rather than silently all becoming "does not mint". The gate
    // itself gets its own tests below.
    clearedStatus: "Reconciled",
    bankLineId: null,
    ...over,
});

const existing = (over: Partial<ExistingBankLine> = {}): ExistingBankLine => ({
    id: "bl-1",
    account: ACCOUNT,
    postedDate: "2026-08-16",
    amountCents: -12_345,
    normalizedPayee: "LOWES #02516",
    checkNumber: null,
    sourceOfRecord: "STATEMENT",
    ...over,
});

const stmt = (over: Partial<StatementLineForAdoption> = {}): StatementLineForAdoption => ({
    sequence: 0,
    postedDate: "2026-08-16",
    amountCents: -12_345,
    normalizedPayee: "LOWES #02516",
    checkNumber: null,
    ...over,
});

// ── planQboMint ──────────────────────────────────────────────────────────────

test("an unlinked, settled QBO observation with no existing line mints one", () => {
    const plan = planQboMint([obs()], [], NOW);
    assert.equal(plan.mint.length, 1);
    assert.equal(plan.mint[0].id, "obs-1");
});

test("the 2-day settle window is respected — QBO can still edit a fresh row", () => {
    assert.equal(QBO_MINT_MIN_AGE_DAYS, 2);
    assert.equal(planQboMint([obs({ postedDate: "2026-08-19" })], [], NOW).mint.length, 0, "1 day old");
    assert.equal(planQboMint([obs({ postedDate: "2026-08-18" })], [], NOW).mint.length, 1, "exactly 2 days old");
    assert.equal(planQboMint([obs({ postedDate: "2026-08-20" })], [], NOW).mint.length, 0, "today");
});

test("an already-linked observation never mints", () => {
    const plan = planQboMint([obs({ bankLineId: "bl-9" })], [], NOW);
    assert.equal(plan.mint.length, 0);
    assert.equal(plan.skipped.alreadyLinked, 1);
});

test("an empty normalized payee is not an identity — it never mints", () => {
    const plan = planQboMint([obs({ normalizedPayee: "" })], [], NOW);
    assert.equal(plan.mint.length, 0);
    assert.equal(plan.skipped.emptyPayee, 1);
});

test("an exact-match STATEMENT line already exists → no mint (statement first)", () => {
    const plan = planQboMint([obs()], [existing()], NOW);
    assert.equal(plan.mint.length, 0);
    assert.equal(plan.skipped.statementLineExists, 1);
});

test("a near-miss existing line does NOT suppress the mint", async t => {
    await t.test("different amount", () => {
        assert.equal(planQboMint([obs()], [existing({ amountCents: -12_346 })], NOW).mint.length, 1);
    });
    // "different date" and "different payee" used to live here and asserted a
    // MINT. With nothing else to tell the rows apart, that is exactly the shape
    // of every twin in the prod dry run (QuickBooks rewrites the payee and
    // sometimes posts a day or two off), so those two inputs now HOLD — see
    // "POSSIBLE TWIN" below. Date and payee still never LINK anything.
    await t.test("different check number", () => {
        assert.equal(planQboMint([obs({ checkNumber: "1027" })], [existing({ checkNumber: "1028" })], NOW).mint.length, 1);
    });
    await t.test("different account", () => {
        assert.equal(planQboMint([obs()], [existing({ account: "OTHER" })], NOW).mint.length, 1);
    });
});

test("re-running mints nothing: the QBO line it made last night is itself a match", () => {
    const first = planQboMint([obs()], [], NOW);
    assert.equal(first.mint.length, 1);
    // Second run, with last night's line now present.
    const second = planQboMint([obs({ bankLineId: null })], [existing({ id: "bl-minted", sourceOfRecord: "QBO" })], NOW);
    assert.equal(second.mint.length, 0, "a re-run must create nothing");
});

test("CARDINALITY: two same-identity QBO transactions mint TWO lines", () => {
    // This business genuinely buys the same thing from the same merchant twice
    // on the same day. Testing "does a line with this key exist" made the
    // second charge disappear from the ledger entirely.
    const plan = planQboMint([obs({ id: "a" }), obs({ id: "b" })], [], NOW);
    assert.equal(plan.mint.length, 2);
    assert.deepEqual(plan.mint.map(o => o.id), ["a", "b"]);
    assert.equal(plan.skipped.statementLineExists, 0);
});

test("CARDINALITY: one existing line covers one observation, not both", () => {
    const plan = planQboMint([obs({ id: "a" }), obs({ id: "b" })], [existing()], NOW);
    assert.equal(plan.mint.length, 1, "the second has nothing to link to and mints");
    assert.equal(plan.skipped.statementLineExists, 1);
});

test("CARDINALITY: a line already claimed by a linked observation does not cover a new one", () => {
    // The statement minted one line; an earlier observation already linked to
    // it. A second QBO observation for the same identity is a SECOND charge.
    const plan = planQboMint(
        [obs({ id: "linked", bankLineId: "bl-1" }), obs({ id: "new" })],
        [existing({ id: "bl-1" })],
        NOW,
    );
    assert.equal(plan.mint.length, 1);
    assert.equal(plan.mint[0].id, "new");
    assert.equal(plan.skipped.alreadyLinked, 1);
});

test("duplicateWithinBatch actually increments — telemetry that never fires is worse than none", () => {
    const none = planQboMint([obs({ id: "a" }), obs({ id: "b", amountCents: -1 })], [], NOW);
    assert.equal(none.skipped.duplicateWithinBatch, 0, "different identities are not duplicates");

    const two = planQboMint([obs({ id: "a" }), obs({ id: "b" })], [], NOW);
    assert.equal(two.skipped.duplicateWithinBatch, 1);

    const three = planQboMint([obs({ id: "a" }), obs({ id: "b" }), obs({ id: "c" })], [], NOW);
    assert.equal(three.skipped.duplicateWithinBatch, 2);
    assert.equal(three.mint.length, 3, "counting them does not stop them minting");
});

test("the identity key is JSON-encoded, so a payee containing a delimiter can't collide", () => {
    const a = bankLineIdentityKey({ account: "A|B", postedDate: "2026-08-16", amountCents: -1, normalizedPayee: "X", checkNumber: null });
    const b = bankLineIdentityKey({ account: "A", postedDate: "2026-08-16", amountCents: -1, normalizedPayee: "B|X", checkNumber: null });
    assert.notEqual(a, b);
});

// ── planStatementAdoption ────────────────────────────────────────────────────

test("a statement line adopts the QBO-minted line instead of minting a twin (QBO first)", () => {
    const plan = planStatementAdoption([stmt()], [existing({ id: "bl-qbo", sourceOfRecord: "QBO" })], ACCOUNT);
    assert.deepEqual([...plan.adopt.entries()], [[0, "bl-qbo"]]);
    assert.deepEqual(plan.mint, []);
});

test("a STATEMENT-sourced line is never adopted — the statement says how many there were", () => {
    const plan = planStatementAdoption([stmt()], [existing({ id: "bl-stmt", sourceOfRecord: "STATEMENT" })], ACCOUNT);
    assert.equal(plan.adopt.size, 0);
    assert.deepEqual(plan.mint, [0]);
});

test("no adoptable line → mint, exactly as before this feature existed", () => {
    const plan = planStatementAdoption([stmt(), stmt({ sequence: 1, amountCents: -900 })], [], ACCOUNT);
    assert.equal(plan.adopt.size, 0);
    assert.deepEqual(plan.mint, [0, 1]);
});

test("adoption needs an EXACT match on every field of the identity", async t => {
    const cases: Array<[string, Partial<ExistingBankLine>]> = [
        ["amount", { amountCents: -12_346 }],
        ["date", { postedDate: "2026-08-15" }],
        ["payee", { normalizedPayee: "HOME DEPOT" }],
        ["check number", { checkNumber: "1027" }],
        ["account", { account: "OTHER" }],
    ];
    for (const [label, over] of cases) {
        await t.test(label, () => {
            const plan = planStatementAdoption([stmt()], [existing({ id: "bl-qbo", sourceOfRecord: "QBO", ...over })], ACCOUNT);
            assert.equal(plan.adopt.size, 0, `${label} must not adopt`);
            assert.deepEqual(plan.mint, [0]);
        });
    }
});

test("N:N adopts deterministically instead of minting a third line", async t => {
    await t.test("two statement lines, two adoptable — both adopt, nothing mints", () => {
        const plan = planStatementAdoption(
            [stmt({ sequence: 0 }), stmt({ sequence: 1 })],
            [
                existing({ id: "bl-y", qbTxnId: "2000", sourceOfRecord: "QBO" }),
                existing({ id: "bl-x", qbTxnId: "1000", sourceOfRecord: "QBO" }),
            ],
            ACCOUNT,
        );
        assert.deepEqual(plan.mint, [], "minting a third line was the duplicate this feature prevents");
        // Sorted by qbTxnId, paired against sorted statement sequence.
        assert.deepEqual([...plan.adopt.entries()], [[0, "bl-x"], [1, "bl-y"]]);
        assert.deepEqual(plan.ambiguous, []);
    });

    await t.test("the pairing is the SAME on a replay, whatever order the rows arrive in", () => {
        const lines = [stmt({ sequence: 0 }), stmt({ sequence: 1 })];
        const a = existing({ id: "bl-y", qbTxnId: "2000", sourceOfRecord: "QBO" });
        const b = existing({ id: "bl-x", qbTxnId: "1000", sourceOfRecord: "QBO" });
        const first = planStatementAdoption(lines, [a, b], ACCOUNT);
        const second = planStatementAdoption([...lines].reverse(), [b, a], ACCOUNT);
        assert.deepEqual([...first.adopt.entries()], [...second.adopt.entries()]);
    });

    await t.test("two statement lines, ONE adoptable — one adopts, one mints, reported", () => {
        const plan = planStatementAdoption(
            [stmt({ sequence: 0 }), stmt({ sequence: 1 })],
            [existing({ id: "bl-qbo", qbTxnId: "1000", sourceOfRecord: "QBO" })],
            ACCOUNT,
        );
        assert.deepEqual([...plan.adopt.entries()], [[0, "bl-qbo"]]);
        assert.deepEqual(plan.mint, [1], "the statement says there were two");
        assert.equal(plan.ambiguous.length, 1, "QBO under-reported — surfaced for a human");
    });

    await t.test("one statement line, two adoptable — one adopts, the stale QBO line stays visible", () => {
        const plan = planStatementAdoption(
            [stmt()],
            [
                existing({ id: "bl-b", qbTxnId: "2000", sourceOfRecord: "QBO" }),
                existing({ id: "bl-a", qbTxnId: "1000", sourceOfRecord: "QBO" }),
            ],
            ACCOUNT,
        );
        assert.deepEqual([...plan.adopt.entries()], [[0, "bl-a"]]);
        assert.deepEqual(plan.mint, []);
    });

    await t.test("a candidate with no qbTxnId still orders stably, by line id", () => {
        const plan = planStatementAdoption(
            [stmt({ sequence: 0 }), stmt({ sequence: 1 })],
            [
                existing({ id: "bl-b", qbTxnId: null, sourceOfRecord: "QBO" }),
                existing({ id: "bl-a", qbTxnId: null, sourceOfRecord: "QBO" }),
            ],
            ACCOUNT,
        );
        assert.deepEqual([...plan.adopt.entries()], [[0, "bl-a"], [1, "bl-b"]]);
    });
});

test("an empty-payee statement line always mints — '' is not an identity", () => {
    const plan = planStatementAdoption(
        [stmt({ normalizedPayee: "" })],
        [existing({ id: "bl-qbo", sourceOfRecord: "QBO", normalizedPayee: "" })],
        ACCOUNT,
    );
    assert.equal(plan.adopt.size, 0);
    assert.deepEqual(plan.mint, [0]);
});

test("CONVERGENCE: both arrival orders end on exactly one canonical line", () => {
    // Order A — QBO first, statement second.
    const mintPlan = planQboMint([obs()], [], NOW);
    assert.equal(mintPlan.mint.length, 1);
    const qboLine = existing({ id: "bl-qbo", sourceOfRecord: "QBO" });
    const adoptA = planStatementAdoption([stmt()], [qboLine], ACCOUNT);
    const linesAfterA = 1 /* the QBO mint */ + adoptA.mint.length;
    assert.equal(linesAfterA, 1, "adoption reused the line rather than minting a twin");
    assert.deepEqual([...adoptA.adopt.values()], ["bl-qbo"]);

    // Order B — statement first, QBO pull second.
    const adoptB = planStatementAdoption([stmt()], [], ACCOUNT);
    assert.deepEqual(adoptB.mint, [0]);
    const stmtLine = existing({ id: "bl-stmt", sourceOfRecord: "STATEMENT" });
    const mintAfterB = planQboMint([obs()], [stmtLine], NOW);
    const linesAfterB = 1 /* the statement mint */ + mintAfterB.mint.length;
    assert.equal(linesAfterB, 1, "the QBO pull found the statement line and minted nothing");
});

test("RE-RUN after convergence still changes nothing, in either order", () => {
    const adopted = existing({ id: "bl-qbo", sourceOfRecord: "STATEMENT" }); // flipped by adoption
    assert.equal(planQboMint([obs()], [adopted], NOW).mint.length, 0);
    // A replayed statement is caught upstream by the content hash, but even if
    // it reached here the adopted line is now STATEMENT-sourced and unadoptable,
    // so it would mint rather than silently re-attach.
    const replay = planStatementAdoption([stmt()], [adopted], ACCOUNT);
    assert.equal(replay.adopt.size, 0);
});

// ── Concurrency (Codex round-2 blocker 2b) ──────────────────────────────────

/**
 * A ledger whose write path is serialized by the identity lock, so the two
 * interleavings can be driven explicitly. Planning happens INSIDE the critical
 * section, which is the whole point — planning outside it is the bug.
 */
function lockedLedger() {
    const lines: ExistingBankLine[] = [];
    const linked = new Map<string, string>();
    let queue: Promise<unknown> = Promise.resolve();
    let seq = 0;

    /** Serializes like pg_advisory_xact_lock on one key would. */
    function withIdentityLock<T>(work: () => Promise<T>): Promise<T> {
        const run = queue.then(work);
        queue = run.then(() => undefined, () => undefined);
        return run;
    }

    return {
        lines,
        linked,
        mint(observations: MintCandidateObservation[], now: Date) {
            return withIdentityLock(async () => {
                // Read → plan → write, all inside the lock.
                const withLinks = observations.map(o => ({ ...o, bankLineId: linked.get(o.id) ?? null }));
                const plan = planQboMint(withLinks, lines, now);
                for (const o of plan.mint) {
                    const id = `bl-minted-${++seq}`;
                    lines.push({
                        id,
                        account: o.account,
                        postedDate: o.postedDate,
                        amountCents: o.amountCents,
                        normalizedPayee: o.normalizedPayee,
                        checkNumber: o.checkNumber,
                        sourceOfRecord: "QBO",
                    });
                    linked.set(o.id, id);
                }
                return plan.mint.length;
            });
        },
    };
}

test("two concurrent mint runs over the same observation create ONE line", async () => {
    const ledger = lockedLedger();
    const observations = [obs()];
    const [a, b] = await Promise.all([
        ledger.mint(observations, NOW),
        ledger.mint(observations, NOW),
    ]);
    assert.equal(a + b, 1, "planning inside the lock is what makes the loser see the winner's line");
    assert.equal(ledger.lines.length, 1);
});

test("two concurrent runs over TWO same-identity observations still create exactly two", async () => {
    const ledger = lockedLedger();
    const observations = [obs({ id: "a" }), obs({ id: "b" })];
    const [x, y] = await Promise.all([
        ledger.mint(observations, NOW),
        ledger.mint(observations, NOW),
    ]);
    assert.equal(x + y, 2, "cardinality survives concurrency — two charges, two lines, no third");
    assert.equal(ledger.lines.length, 2);
});

test("a third run after both mints is a no-op", async () => {
    const ledger = lockedLedger();
    const observations = [obs({ id: "a" }), obs({ id: "b" })];
    await Promise.all([ledger.mint(observations, NOW), ledger.mint(observations, NOW)]);
    assert.equal(await ledger.mint(observations, NOW), 0);
    assert.equal(ledger.lines.length, 2);
});

test("both write paths take the SAME lock key, and plan inside it", () => {
    // Two paths locking on two spellings of one intent is the same as not
    // locking at all, and a lock taken AFTER the planning read protects nothing.
    assert.equal(BANK_LINE_IDENTITY_LOCK, "bank-line-identity");
    const cron = readFileSync(join(repoRoot, "src/app/api/cron/bank-register-pull/route.ts"), "utf8");
    const ingest = readFileSync(join(repoRoot, "src/app/api/integrations/bank-ledger/ingest/route.ts"), "utf8");
    for (const [label, source, planner] of [
        ["cron mint", cron, "planQboMint("],
        ["statement ingest", ingest, "planStatementAdoption("],
    ] as const) {
        const lockAt = source.indexOf("pg_advisory_xact_lock(hashtext(${BANK_LINE_IDENTITY_LOCK}))");
        assert.ok(lockAt > 0, `${label} must take the shared identity lock`);
        const planAt = source.indexOf(planner);
        assert.ok(planAt > lockAt, `${label} must PLAN inside the lock, not before it`);
    }
});

// ── One canonical identity across raw descriptors (Codex round-3 P0 3) ──────

/**
 * REAL-SHAPED descriptors, not matching ones. The earlier convergence tests
 * passed only because their fixtures already agreed on the payee — the actual
 * pull appends the QBO transaction type, so the two sides never matched in
 * production and every adoption missed.
 */
const QBO_MEMO = "LOWES #02516 POS DEB C#8516 07/01/26";
const STATEMENT_RAW = "LOWES #02516 POS DEB C#8516 07/01/26";

test("the identity payee comes from the BANK FEED memo, not QuickBooks' name", () => {
    // QBO's `name` is Intuit-normalized ("Lowes"); the statement's descriptor is
    // not. Keying off the name produced two identities for one transaction.
    assert.equal(bankLineIdentityPayee({ memo: STATEMENT_RAW, name: "Lowes" }), "LOWES #02516");
    assert.equal(bankLineIdentityPayee({ memo: QBO_MEMO, name: "Lowes" }), "LOWES #02516");
    assert.equal(
        bankLineIdentityPayee({ memo: QBO_MEMO, name: "Lowes" }),
        bankLineIdentityPayee({ memo: STATEMENT_RAW, name: "Lowes" }),
        "the two sources must land on ONE key",
    );
});

test("the name is a FALLBACK, used only when the feed sent no memo", () => {
    assert.equal(bankLineIdentityPayee({ memo: null, name: "Lowes" }), "LOWES");
    assert.equal(bankLineIdentityPayee({ memo: "   ", name: "Lowes" }), "LOWES");
    assert.equal(bankLineIdentityPayee({ memo: null, name: null }), "");
});

test("the transaction type is NEVER part of identity", () => {
    // Appending it is what made every comparison miss.
    const line = registerRowToIngestLine({
        date: "2026-08-16", qbType: "Expense", qbTxnId: "6625",
        docNum: null, name: "Lowes", memo: QBO_MEMO, amountCents: -12_345,
    });
    assert.ok(line);
    assert.equal(line.rawDescriptor, QBO_MEMO, "the memo verbatim, with no type appended");
    assert.doesNotMatch(line.rawDescriptor, /Expense/);
});

test("with no memo the descriptor is the bare name, still no type", () => {
    const line = registerRowToIngestLine({
        date: "2026-08-16", qbType: "Expense", qbTxnId: "6625",
        docNum: null, name: "Lowes", memo: null, amountCents: -12_345,
    });
    assert.ok(line);
    assert.equal(line.rawDescriptor, "Lowes");
});

test("CONVERGENCE with MISMATCHED raw descriptors: QBO first, statement second", () => {
    // 1. The pull mints from the QBO row.
    const observation = obs({ rawDescriptor: QBO_MEMO, normalizedPayee: bankLineIdentityPayee({ memo: QBO_MEMO }) });
    const mintPlan = planQboMint([observation], [], NOW);
    assert.equal(mintPlan.mint.length, 1);
    const minted = existing({ id: "bl-qbo", qbTxnId: "6625", sourceOfRecord: "QBO", normalizedPayee: bankLineIdentityPayee({ memo: QBO_MEMO }) });

    // 2. The statement arrives with its OWN descriptor and must adopt it.
    const adoption = planStatementAdoption(
        [stmt({ normalizedPayee: bankLineIdentityPayee({ memo: STATEMENT_RAW }) })],
        [minted],
        ACCOUNT,
    );
    assert.deepEqual([...adoption.adopt.entries()], [[0, "bl-qbo"]], "the twin this used to create is the bug");
    assert.deepEqual(adoption.mint, []);
});

test("CONVERGENCE with MISMATCHED raw descriptors: statement first, QBO second", () => {
    const statementLine = existing({ id: "bl-stmt", sourceOfRecord: "STATEMENT", normalizedPayee: bankLineIdentityPayee({ memo: STATEMENT_RAW }) });
    const observation = obs({ rawDescriptor: QBO_MEMO, normalizedPayee: bankLineIdentityPayee({ memo: QBO_MEMO }) });
    const plan = planQboMint([observation], [statementLine], NOW);
    assert.equal(plan.mint.length, 0, "the pull must SEE the statement's line, not mint beside it");
    assert.equal(plan.skipped.statementLineExists, 1);
});

test("adoption copies the statement's descriptor, so the card owner is not lost", () => {
    // The QBO descriptor has no C#tail; the statement's is the only evidence of
    // whose card it was. Leaving the QBO text behind left every adopted line
    // owned by "office" and nobody was ever asked for the receipt.
    const source = readFileSync(join(repoRoot, "src/app/api/integrations/bank-ledger/ingest/route.ts"), "utf8");
    assert.match(source, /rawDescriptor: line\.rawDescriptor/);
    assert.match(source, /normalizedPayee: line\.normalizedPayee/);
    assert.match(source, /checkNumber: line\.checkNumber/);
    // And it stays scoped to lines the statement actually adopted.
    assert.match(source, /where: \{ id: bankLineId, sourceOfRecord: "QBO" \}/);
});

test("both write paths derive identity from the RAW descriptor, not a stored column", () => {
    for (const file of [
        "src/app/api/cron/bank-register-pull/route.ts",
        "src/app/api/integrations/bank-ledger/ingest/route.ts",
    ]) {
        const source = readFileSync(join(repoRoot, file), "utf8");
        assert.match(source, /bankLineIdentityPayee\(/, `${file} must use the shared identity function`);
    }
});

// ── Cross-source tier, possible-twin hold, mint floor ───────────────────────
//
// Real-shaped text from a prod snapshot: QuickBooks' copy of a card swipe and
// the statement's, for one transaction. Their payee keys never agree.

const QBO_CARD = "AMAZON MKTPL*5P8CX1MR2Amzn.combill WA C#6098DBT CRD XXXX XXXXXX XXXX1368-MISCELLANEOUS DEBIT";
const STMT_CARD = "MISCELLANEOUS DEBIT AMAZON MKTPL*5P8CX1MR2 Amzn.com/bill WA C#6098 DBT CRD 2331 08/14/26 62841368";
const cardObs = (over: Partial<MintCandidateObservation> = {}) =>
    obs({ rawDescriptor: QBO_CARD, normalizedPayee: bankLineIdentityPayee({ memo: QBO_CARD }), ...over });
const cardLine = (over: Partial<ExistingBankLine> = {}) =>
    existing({ rawDescriptor: STMT_CARD, normalizedPayee: bankLineIdentityPayee({ memo: STMT_CARD }), ...over });
const cardStmt = (over: Partial<StatementLineForAdoption> = {}) =>
    stmt({ rawDescriptor: STMT_CARD, normalizedPayee: bankLineIdentityPayee({ memo: STMT_CARD }), ...over });

test("CROSS-SOURCE: a reformatted QBO row finds its statement line instead of minting beside it", () => {
    assert.notEqual(cardObs().normalizedPayee, cardLine().normalizedPayee, "the exact key cannot see it");
    const plan = planQboMint([cardObs()], [cardLine()], NOW);
    assert.equal(plan.mint.length, 0);
    assert.equal(plan.skipped.crossSourceLineExists, 1);
    assert.equal(plan.skipped.statementLineExists, 0);
    assert.deepEqual(plan.possibleTwins, []);
});

test("CROSS-SOURCE CONVERGENCE: QBO first and statement first both end on one line; reruns change nothing", () => {
    // Order A — QBO first: nothing to find, it mints; the statement ADOPTS that line.
    assert.equal(planQboMint([cardObs()], [], NOW).mint.length, 1);
    const qboLine = existing({ id: "bl-qbo", qbTxnId: "7278", sourceOfRecord: "QBO", rawDescriptor: QBO_CARD, normalizedPayee: cardObs().normalizedPayee });
    const adoptA = planStatementAdoption([cardStmt()], [qboLine], ACCOUNT);
    assert.deepEqual([...adoptA.adopt.entries()], [[0, "bl-qbo"]]);
    assert.deepEqual(adoptA.mint, []);
    // Rerun after A: the adopted line now carries the statement's text and source.
    const adopted = cardLine({ id: "bl-qbo", sourceOfRecord: "STATEMENT" });
    assert.equal(planQboMint([cardObs({ bankLineId: "bl-qbo" })], [adopted], NOW).mint.length, 0);
    assert.equal(planStatementAdoption([cardStmt()], [adopted], ACCOUNT).adopt.size, 0);

    // Order B — statement first: the statement mints; the QBO pass finds it.
    assert.deepEqual(planStatementAdoption([cardStmt()], [], ACCOUNT).mint, [0]);
    assert.equal(planQboMint([cardObs()], [cardLine({ id: "bl-stmt" })], NOW).mint.length, 0);
    // And once reconcile has linked it, the rerun is a no-op.
    const rerun = planQboMint([cardObs({ bankLineId: "bl-stmt" })], [cardLine({ id: "bl-stmt" })], NOW);
    assert.equal(rerun.mint.length, 0);
    assert.equal(rerun.skipped.alreadyLinked, 1);
});

test("CROSS-SOURCE: two same-day purchases with different auth numbers stay TWO lines", () => {
    const other = QBO_CARD.replace("XXXX1368", "XXXX5555");
    const plan = planQboMint(
        [cardObs({ id: "a" }), cardObs({ id: "b", rawDescriptor: other, normalizedPayee: bankLineIdentityPayee({ memo: other }) })],
        [cardLine()],
        NOW,
    );
    assert.equal(plan.skipped.crossSourceLineExists, 1);
    assert.deepEqual(plan.mint.map(o => o.id), ["b"], "its tail contradicts the only line, which is taken anyway");
});

test("POSSIBLE TWIN: an unclaimed statement line of the same amount nearby, with nothing to tell them apart, HOLDS the mint", async t => {
    await t.test("different date within the window (was: mints)", () => {
        const plan = planQboMint([obs()], [existing({ postedDate: "2026-08-15" })], NOW);
        assert.equal(plan.mint.length, 0);
        assert.equal(plan.skipped.possibleTwin, 1);
        assert.deepEqual(plan.possibleTwins, [{ observationId: "obs-1", bankLineIds: ["bl-1"] }]);
    });
    await t.test("different payee, same date (was: mints)", () => {
        const plan = planQboMint([obs()], [existing({ normalizedPayee: "HOME DEPOT" })], NOW);
        assert.equal(plan.mint.length, 0);
        assert.equal(plan.skipped.possibleTwin, 1);
    });
    await t.test("the real payroll shape: QuickBooks' own text, two days before the bank's ACH", () => {
        const plan = planQboMint(
            [obs({ rawDescriptor: "Debit tax", normalizedPayee: "DEBIT TAX", postedDate: "2026-08-14", amountCents: -303_623 })],
            [existing({
                postedDate: "2026-08-16", amountCents: -303_623,
                rawDescriptor: "PREAUTHORIZED ACH DEBIT TAX 859938 GUSTO Golden Touch Remodelin 6seml7bnbbs CCD",
                normalizedPayee: "PREAUTHORIZED ACH DEBIT TAX GUSTO GOLDEN TOUCH REMODELIN 6SEML7BNBBS",
            })],
            NOW,
        );
        assert.equal(plan.mint.length, 0);
        assert.equal(plan.skipped.possibleTwin, 1);
    });
    await t.test(`${POSSIBLE_TWIN_DAYS} days apart still holds; one day more mints`, () => {
        assert.equal(planQboMint([obs()], [existing({ postedDate: "2026-08-13" })], NOW).skipped.possibleTwin, 1);
        assert.equal(planQboMint([obs()], [existing({ postedDate: "2026-08-12" })], NOW).mint.length, 1);
    });
    await t.test("a statement line a linked observation already holds is not a twin: the second charge mints", () => {
        const plan = planQboMint([obs({ id: "linked", bankLineId: "bl-1" }), obs({ id: "new", postedDate: "2026-08-15" })], [existing()], NOW);
        assert.deepEqual(plan.mint.map(o => o.id), ["new"]);
    });
    await t.test("an unclaimed QBO-sourced line does not hold: only the statement's word does", () => {
        assert.equal(planQboMint([obs()], [existing({ postedDate: "2026-08-15", sourceOfRecord: "QBO" })], NOW).mint.length, 1);
    });
});

test("POSSIBLE TWIN: evidence that the rows DIFFER lets the mint through", async t => {
    await t.test("a different auth tail", () => {
        const plan = planQboMint([cardObs()], [cardLine({ rawDescriptor: STMT_CARD.replace("62841368", "62849999") })], NOW);
        assert.equal(plan.mint.length, 1);
        assert.equal(plan.skipped.possibleTwin, 0);
    });
    await t.test("a different card", () => {
        const plan = planQboMint([cardObs()], [cardLine({ postedDate: "2026-08-15", rawDescriptor: STMT_CARD.replace("C#6098", "C#8516") })], NOW);
        assert.equal(plan.mint.length, 1);
    });
    await t.test("a different check number", () => {
        assert.equal(planQboMint([obs({ checkNumber: "1027" })], [existing({ checkNumber: "1028", postedDate: "2026-08-15" })], NOW).mint.length, 1);
    });
});

test("POSSIBLE TWIN: a row the cross-source rule ties to a line another observation took by exact key is held, never minted", () => {
    const line = cardLine();
    const plan = planQboMint(
        [obs({ id: "exact", rawDescriptor: "keyed by hand", normalizedPayee: line.normalizedPayee }), cardObs({ id: "card" })],
        [line],
        NOW,
    );
    assert.equal(plan.skipped.statementLineExists, 1);
    assert.equal(plan.skipped.possibleTwin, 1);
    assert.deepEqual(plan.mint, []);
});

test("CLAIMS ARE BY LINE ID: a line linked across sources is not offered to a second observation that shares its key", () => {
    // Counting claims by KEY left bl-1 looking free (its linked observation has a
    // different key), so "y" was told "covered" by a line reconcile could never
    // link it to — skipped forever, never minted, never linked.
    const line = cardLine();
    const plan = planQboMint([cardObs({ id: "x", bankLineId: "bl-1" }), obs({ id: "y", normalizedPayee: line.normalizedPayee })], [line], NOW);
    assert.equal(plan.skipped.statementLineExists, 0);
    assert.deepEqual(plan.mint.map(o => o.id), ["y"]);
});

test("MINT FLOOR: nothing dated before it mints; unset is the old behavior", () => {
    const before = obs({ id: "before", postedDate: "2026-08-04" });
    const on = obs({ id: "on", postedDate: "2026-08-05", amountCents: -1 });
    const floored = planQboMint([before, on], [], NOW, { floor: "2026-08-05" });
    assert.deepEqual(floored.mint.map(o => o.id), ["on"]);
    assert.equal(floored.skipped.belowFloor, 1);
    assert.deepEqual(planQboMint([before, on], [], NOW).mint.map(o => o.id), ["before", "on"]);
    assert.deepEqual(planQboMint([before, on], [], NOW, { floor: null }).mint.map(o => o.id), ["before", "on"]);
});

test("parseMintFloor: ONLY unset is no floor; a real date is a floor; anything else, blank included, is refused", () => {
    assert.deepEqual(parseMintFloor(undefined), { ok: true, floor: null });
    assert.deepEqual(parseMintFloor("2026-11-05"), { ok: true, floor: "2026-11-05" });
    assert.deepEqual(parseMintFloor(" 2026-11-05 "), { ok: true, floor: "2026-11-05" });
    for (const bad of ["", "  ", "2026-02-30", "11/05/2026", "2026-11-5", "yesterday"]) assert.equal(parseMintFloor(bad).ok, false, JSON.stringify(bad));
});

test("an invalid floor SKIPS THE MINT on the record and loudly, without failing the pull or its stamp", () => {
    const cron = readFileSync(join(repoRoot, "src/app/api/cron/bank-register-pull/route.ts"), "utf8");
    assert.match(cron, /parseMintFloor\(process\.env\[BANK_LINE_MINT_FLOOR_ENV\]\)/);
    // A recorded reason and complete: true (the stamp is not withheld for it) — no throw.
    assert.match(cron, /if \(!floorSetting\.ok\) \{\s*console\.error\([^)]*mint skipped`\);\s*return \{ minted: 0, skipped: \{ invalidMintFloor: 1 \}, complete: true,/);
    assert.doesNotMatch(cron, /if \(!floorSetting\.ok\) \{\s*throw/);
    // A valid floor reaches the planner.
    assert.match(cron, /mintBatches\(account, floorSetting\.floor,/);
    assert.match(cron, /new Date\(\),\s*\{ floor \},\s*\);/);
});

test("the mint reads free statement lines from POSSIBLE_TWIN_DAYS before its window, so the hold works on the window's first days", () => {
    const cron = readFileSync(join(repoRoot, "src/app/api/cron/bank-register-pull/route.ts"), "utf8");
    assert.match(cron, /const holdSince = new Date\(since\.getTime\(\) - POSSIBLE_TWIN_DAYS \* 86_400_000\);/);
    assert.match(cron, /\{ postedDate: \{ gte: holdSince, lt: since \}, sourceOfRecord: "STATEMENT", observations: \{ none: \{ source: "QBO_REGISTER" \} \} \}/);
    // And the planner holds on a line just before the window (3 days before an observation on the window's first day).
    const plan = planQboMint([obs({ postedDate: "2026-08-10" })], [existing({ postedDate: "2026-08-07" })], NOW);
    assert.equal(plan.skipped.possibleTwin, 1);
});

test("the cron's logged summary carries the cross-source counts and the held and unresolved observation ids", () => {
    const cron = readFileSync(join(repoRoot, "src/app/api/cron/bank-register-pull/route.ts"), "utf8");
    for (const field of ["crossSourceProposed", "crossSourceLinked", "crossSourceUnresolvedObservationIds", "crossSourceExcludedForConflict", "crossSourceSkipped"]) {
        assert.match(cron, new RegExp(`${field}: result\\.`), field);
    }
    assert.match(cron, /possibleTwinObservationIds: \[\.\.\.possibleTwinObservationIds\]/);
});

test("ORDER-INDEPENDENT exact pass: two observations on one line's key, one corroborated, end the same in either order", () => {
    // A carries the line's auth tail, B a different one; both share the line's exact key.
    const key = cardLine().normalizedPayee;
    const a = cardObs({ id: "a", qbTxnId: "200", normalizedPayee: key });
    const otherRaw = QBO_CARD.replace("XXXX1368", "XXXX5555");
    const b = cardObs({ id: "b", qbTxnId: "100", rawDescriptor: otherRaw, normalizedPayee: key });
    const line = cardLine();
    const ab = planQboMint([a, b], [line], NOW);
    const ba = planQboMint([b, a], [line], NOW);
    assert.deepEqual(ab.skipped, ba.skipped);
    assert.deepEqual(ab.mint.map(o => o.id), ["b"], "the corroborated claim wins the line; the other is a second charge");
    assert.deepEqual(ba.mint.map(o => o.id), ["b"]);
    assert.deepEqual(ab.possibleTwins, ba.possibleTwins);
});

test("EXACT PASS RESERVES corroborated lines first: lines A and B, observations A, A, B — B gets its own line in every order", () => {
    // Two same-key statement lines with auth tails 1111 and 2222; three same-key
    // observations, two carrying 1111 and one 2222, in qbTxnId order A, A, B.
    // The second A must NOT take line B as a fallback and leave B held.
    const key = "SAME KEY";
    const qboTail = (tail: string) => QBO_CARD.replace("XXXX1368", `XXXX${tail}`);
    const stmtTail = (tail: string) => STMT_CARD.replace("62841368", `6284${tail}`);
    const lineA = cardLine({ id: "bl-a", rawDescriptor: stmtTail("1111"), normalizedPayee: key });
    const lineB = cardLine({ id: "bl-b", rawDescriptor: stmtTail("2222"), normalizedPayee: key });
    const a1 = cardObs({ id: "a1", qbTxnId: "100", rawDescriptor: qboTail("1111"), normalizedPayee: key });
    const a2 = cardObs({ id: "a2", qbTxnId: "200", rawDescriptor: qboTail("1111"), normalizedPayee: key });
    const b = cardObs({ id: "b", qbTxnId: "300", rawDescriptor: qboTail("2222"), normalizedPayee: key });
    const orders = [[a1, a2, b], [b, a2, a1], [a2, b, a1], [b, a1, a2]];
    const plans = orders.map(order => planQboMint(order, [lineA, lineB], NOW));
    for (const plan of plans) {
        assert.equal(plan.skipped.statementLineExists, 2, "a1 takes line A, b takes line B");
        assert.deepEqual(plan.mint, [], "nothing mints beside two existing lines");
        assert.deepEqual(plan.possibleTwins, [{ observationId: "a2", bankLineIds: ["bl-a"] }], "the surplus A is the one held, against line A");
    }
    for (const plan of plans.slice(1)) assert.deepEqual(plan.skipped, plans[0].skipped);
});

test("ORDER-INDEPENDENT exact pass: with nothing corroborated, qbTxnId decides, not input order", () => {
    const a = obs({ id: "a", qbTxnId: "200" });
    const b = obs({ id: "b", qbTxnId: "100" });
    assert.deepEqual(planQboMint([a, b], [existing()], NOW).mint.map(o => o.id), ["a"]);
    assert.deepEqual(planQboMint([b, a], [existing()], NOW).mint.map(o => o.id), ["a"]);
});

test("CROSS-SOURCE in the mint pairs with STATEMENT lines only", () => {
    const plan = planQboMint([cardObs()], [cardLine({ sourceOfRecord: "QBO" })], NOW);
    assert.equal(plan.skipped.crossSourceLineExists, 0);
    assert.equal(plan.mint.length, 1);
});

test("ADOPTION tier 2 leaves rows of an identity the exact tier marked ambiguous alone", () => {
    const keyed = existing({ id: "bl-k", sourceOfRecord: "QBO" });
    const card = existing({ id: "bl-card", sourceOfRecord: "QBO", rawDescriptor: QBO_CARD, normalizedPayee: cardObs().normalizedPayee });
    // Two statement lines on one exact key against one QBO line on it: the
    // second is the exact tier's ambiguity, and its auth tail must not settle it.
    const plan = planStatementAdoption([stmt({ sequence: 0 }), stmt({ sequence: 1, rawDescriptor: STMT_CARD })], [keyed, card], ACCOUNT);
    assert.equal(plan.ambiguous.length, 1);
    assert.deepEqual([...plan.adopt.entries()], [[0, "bl-k"]]);
    assert.deepEqual(plan.mint, [1]);
    // Control: outside an ambiguous identity the same tail does adopt.
    const control = planStatementAdoption([cardStmt({ sequence: 1 })], [card], ACCOUNT);
    assert.deepEqual([...control.adopt.entries()], [[1, "bl-card"]]);
});

test("ADOPTION tier 2 leaves the QBO side of an exact-ambiguous identity alone too", () => {
    // One statement line on key K against TWO QBO lines on K: one adopts, the
    // other is the exact tier's leftover. Its auth tail must not let it adopt a
    // statement row from a DIFFERENT exact key.
    const keyed = existing({ id: "bl-k1", qbTxnId: "100", sourceOfRecord: "QBO" });
    const surplus = existing({ id: "bl-k2", qbTxnId: "200", sourceOfRecord: "QBO", rawDescriptor: QBO_CARD });
    const plan = planStatementAdoption([stmt({ sequence: 0 }), cardStmt({ sequence: 1 })], [keyed, surplus], ACCOUNT);
    assert.deepEqual([...plan.adopt.entries()], [[0, "bl-k1"]]);
    assert.deepEqual(plan.mint, [1], "the card row mints rather than adopting the exact tier's leftover");
    // Control: the same QBO line on its own key does adopt that row.
    const alone = planStatementAdoption([cardStmt({ sequence: 1 })], [existing({ id: "bl-k2", sourceOfRecord: "QBO", rawDescriptor: QBO_CARD, normalizedPayee: cardObs().normalizedPayee })], ACCOUNT);
    assert.deepEqual([...alone.adopt.entries()], [[1, "bl-k2"]]);
});

test("ADOPTION tier 2 parses each side with its own format", () => {
    // A QBO-sourced line whose stored text is statement-shaped is not read as QuickBooks evidence.
    const statementShaped = existing({ id: "bl-qbo", sourceOfRecord: "QBO", rawDescriptor: STMT_CARD, normalizedPayee: "SOMETHING ELSE" });
    assert.equal(planStatementAdoption([cardStmt()], [statementShaped], ACCOUNT).adopt.size, 0);
});

test("ADOPTION: two statement lines sharing one tail against one QBO line: nothing adopts, both mint, the QBO line is named", () => {
    const qboLine = existing({ id: "bl-qbo", sourceOfRecord: "QBO", rawDescriptor: QBO_CARD, normalizedPayee: cardObs().normalizedPayee });
    const plan = planStatementAdoption([cardStmt({ sequence: 0 }), cardStmt({ sequence: 1, rawDescriptor: STMT_CARD.replace("2331", "2332") })], [qboLine], ACCOUNT);
    assert.equal(plan.adopt.size, 0);
    assert.deepEqual(plan.mint, [0, 1]);
    assert.deepEqual(plan.possibleTwins, [{ sequence: 0, bankLineIds: ["bl-qbo"] }, { sequence: 1, bankLineIds: ["bl-qbo"] }]);
});

test("ADOPTION: an ACH line QuickBooks posted two days early still mints, and names its likely QBO twin", () => {
    const qboLine = existing({ id: "bl-qbo", sourceOfRecord: "QBO", postedDate: "2026-08-14", rawDescriptor: "Debit tax", normalizedPayee: "DEBIT TAX" });
    const plan = planStatementAdoption(
        [stmt({ rawDescriptor: "PREAUTHORIZED ACH DEBIT TAX 859938 GUSTO Golden Touch Remodelin 6seml7bnbbs CCD", normalizedPayee: "PREAUTHORIZED ACH DEBIT TAX GUSTO" })],
        [qboLine],
        ACCOUNT,
    );
    assert.deepEqual(plan.mint, [0]);
    assert.deepEqual(plan.possibleTwins, [{ sequence: 0, bankLineIds: ["bl-qbo"] }]);
});

test("ADOPTION: a QBO line whose tail contradicts is neither adopted nor reported", () => {
    const qboLine = existing({ id: "bl-qbo", sourceOfRecord: "QBO", rawDescriptor: QBO_CARD.replace("XXXX1368", "XXXX5555"), normalizedPayee: cardObs().normalizedPayee });
    const plan = planStatementAdoption([cardStmt()], [qboLine], ACCOUNT);
    assert.equal(plan.adopt.size, 0);
    assert.deepEqual(plan.possibleTwins, []);
});
