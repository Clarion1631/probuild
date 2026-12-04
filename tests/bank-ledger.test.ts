import assert from "node:assert/strict";
import test from "node:test";
import {
    normalizePayee,
    versionedHash,
    computeStatementContentHash,
    computeQboLineContentHash,
    isValidCalendarDate,
    isSafeCents,
    reconcileObservations,
    reconcileCrossSource,
    crossSourceEvidence,
    validateStatementSemantics,
    validateRefundEventSigns,
    INT4_MIN,
    INT4_MAX,
} from "../src/lib/bank-ledger";

test("normalizePayee", async t => {
    await t.test("strips POS/DBT rail metadata and card-ref tokens", () => {
        assert.equal(
            normalizePayee("PAYPAL *CONSTRUCTIO Int Fee 0825 07/01/26\n61333624 4029357733 00 C# 6098"),
            "PAYPAL CONSTRUCTIO",
        );
    });

    await t.test("cuts everything from POS DEB onward, leaving store/address", () => {
        assert.equal(
            normalizePayee("WM SUPERCENTER #5462 430 SE 192ND AVE POS\nDEB 1639 06/30/26 00007483 VANCOUVER WA\nC#6098"),
            "WM SUPERCENTER #5462 430 SE 192ND AVE",
        );
    });

    await t.test("keeps the sub-merchant name after an asterisk (person-to-person rails)", () => {
        // Cash App / PayPal payee names after "*" must survive normalization —
        // they're the actual counterparty, and collapsing them away would
        // reproduce the Chevron/Cash App wrong-match class of bug.
        assert.equal(
            normalizePayee("CASH APP*KANDI SNYDER Oakland CA C#4297\nDBT CRD 1545 06/30/26 47250398"),
            "CASH APP KANDI SNYDER OAKLAND CA",
        );
    });

    await t.test("strips phone numbers and DBT CRD rail metadata", () => {
        assert.equal(
            normalizePayee("LOWES #00907* 866-483-7521 NC C#6098 DBT CRD\n1038 06/30/26 63150228"),
            "LOWES #00907 NC",
        );
    });

    await t.test("strips masked account tails and trailing ACH SEC codes", () => {
        assert.equal(
            normalizePayee("TRANS PMT 360 SHEFFIELD FI ADKINS JUSTIN T 60\n*****3255001 PPD"),
            "TRANS PMT 360 SHEFFIELD FI ADKINS JUSTIN T 60",
        );
    });

    await t.test("keeps Gusto's FEE/TAX/NET/TLR prefix (a real semantic distinction)", () => {
        assert.equal(
            normalizePayee("FEE 656969 GUSTO Golden Touch Remodelin\n6seml5vu8me CCD"),
            "FEE GUSTO GOLDEN TOUCH REMODELIN 6SEML5VU8ME",
        );
    });

    await t.test("short descriptors with no rail metadata pass through unchanged (uppercased)", () => {
        assert.equal(normalizePayee("DEPOSIT"), "DEPOSIT");
        assert.equal(normalizePayee("hello world"), "HELLO WORLD");
    });

    await t.test("collapses a POS CRE (refund) descriptor the same way as POS DEB", () => {
        assert.equal(
            normalizePayee("LOWES #01632* VANCOUVER WA C#6098 POS\nCRE 0000 07/02/26 94985882"),
            "LOWES #01632 VANCOUVER WA",
        );
    });

    await t.test("empty/falsy input returns an empty string", () => {
        assert.equal(normalizePayee(""), "");
    });

    await t.test("a descriptor consisting entirely of stripped rail metadata returns an empty string", () => {
        // Callers (the ingest route) must treat "" as exceptional, not a
        // normal identity — this test just documents that normalizePayee
        // itself makes no attempt to avoid producing "".
        assert.equal(normalizePayee("C#6098 866-483-7521 07/01/26 123456"), "");
    });
});

test("versionedHash", async t => {
    await t.test("is deterministic for identical fields", () => {
        assert.equal(versionedHash(["a", 1, "b"]), versionedHash(["a", 1, "b"]));
    });

    await t.test("does not collide across a delimiter boundary between two fields", () => {
        // The bug the versioned JSON encoding replaces: joining with "|"
        // would make ("a|b", "c") and ("a", "b|c") hash identically.
        assert.notEqual(versionedHash(["a|b", "c"]), versionedHash(["a", "b|c"]));
    });

    await t.test("is a 64-char lowercase hex sha256 digest", () => {
        assert.match(versionedHash(["x"]), /^[0-9a-f]{64}$/);
    });
});

test("computeStatementContentHash", async t => {
    const base = {
        account: "WTB-0723",
        periodStart: "2026-07-01",
        periodEnd: "2026-07-31",
        openingCents: 100000,
        closingCents: 200000,
        lines: [{ postedDate: "2026-07-16", amountCents: -7400, rawDescriptor: "US MARKET", checkNumber: null }],
    };

    await t.test("is deterministic for identical input", () => {
        assert.equal(computeStatementContentHash(base), computeStatementContentHash({ ...base }));
    });

    await t.test("changes when any field changes", () => {
        assert.notEqual(computeStatementContentHash(base), computeStatementContentHash({ ...base, account: "WTB-8516" }));
        assert.notEqual(computeStatementContentHash(base), computeStatementContentHash({ ...base, openingCents: 100001 }));
        assert.notEqual(
            computeStatementContentHash(base),
            computeStatementContentHash({ ...base, lines: [{ ...base.lines[0], amountCents: -7401 }] }),
        );
    });

    await t.test("changes when line order changes", () => {
        const twoLines = {
            ...base,
            lines: [
                { postedDate: "2026-07-16", amountCents: -100, rawDescriptor: "A", checkNumber: null },
                { postedDate: "2026-07-17", amountCents: -200, rawDescriptor: "B", checkNumber: null },
            ],
        };
        const reordered = { ...twoLines, lines: [...twoLines.lines].reverse() };
        assert.notEqual(computeStatementContentHash(twoLines), computeStatementContentHash(reordered));
    });
});

test("isValidCalendarDate", async t => {
    await t.test("accepts real calendar dates", () => {
        assert.equal(isValidCalendarDate("2026-07-16"), true);
        assert.equal(isValidCalendarDate("2026-02-28"), true);
        assert.equal(isValidCalendarDate("2028-02-29"), true); // leap year
    });

    await t.test("rejects a day that doesn't exist in that month", () => {
        assert.equal(isValidCalendarDate("2026-02-31"), false);
        assert.equal(isValidCalendarDate("2026-04-31"), false);
    });

    await t.test("rejects a non-leap-year February 29th", () => {
        assert.equal(isValidCalendarDate("2026-02-29"), false);
    });

    await t.test("rejects malformed shapes", () => {
        assert.equal(isValidCalendarDate("2026/07/16"), false);
        assert.equal(isValidCalendarDate("26-07-16"), false);
        assert.equal(isValidCalendarDate(""), false);
    });

    await t.test("rejects non-string input", () => {
        assert.equal(isValidCalendarDate(20260716), false);
        assert.equal(isValidCalendarDate(null), false);
        assert.equal(isValidCalendarDate(undefined), false);
    });

    await t.test("rejects an implausible year", () => {
        assert.equal(isValidCalendarDate("0026-07-16"), false);
        assert.equal(isValidCalendarDate("9999-07-16"), false);
    });
});

test("isSafeCents", async t => {
    await t.test("accepts safe integers within int4 bounds", () => {
        assert.equal(isSafeCents(0), true);
        assert.equal(isSafeCents(-7400), true);
        assert.equal(isSafeCents(INT4_MIN), true);
        assert.equal(isSafeCents(INT4_MAX), true);
    });

    await t.test("rejects values outside int4 bounds", () => {
        assert.equal(isSafeCents(INT4_MAX + 1), false);
        assert.equal(isSafeCents(INT4_MIN - 1), false);
    });

    await t.test("rejects non-integers and unsafe values", () => {
        assert.equal(isSafeCents(1.5), false);
        assert.equal(isSafeCents(Number.MAX_SAFE_INTEGER + 1), false);
        assert.equal(isSafeCents(NaN), false);
        assert.equal(isSafeCents(Infinity), false);
    });

    await t.test("rejects non-number input", () => {
        assert.equal(isSafeCents("100"), false);
        assert.equal(isSafeCents(null), false);
    });
});

test("reconcileObservations", async t => {
    await t.test("links a QBO observation to a canonical BankLine on an exact account+date+amount+payee match", () => {
        const observations = [{ id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null, bankLineId: null }];
        const bankLines = [{ id: "bl1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null }];
        assert.deepEqual(reconcileObservations(observations, bankLines), { links: [{ observationId: "obs1", bankLineId: "bl1" }], ambiguous: [], pairedByOrder: [] });
    });

    await t.test("does not link when there is no exact match", () => {
        const observations = [{ id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null, bankLineId: null }];
        const bankLines = [{ id: "bl1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7401, normalizedPayee: "US MARKET", checkNumber: null }];
        assert.deepEqual(reconcileObservations(observations, bankLines), { links: [], ambiguous: [], pairedByOrder: [] });
    });

    await t.test("skips observations already linked to a canonical BankLine", () => {
        const observations = [{ id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null, bankLineId: "already-linked" }];
        const bankLines = [{ id: "bl1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null }];
        assert.deepEqual(reconcileObservations(observations, bankLines), { links: [], ambiguous: [], pairedByOrder: [] });
    });

    await t.test("Codex round-3 defect 1: 1 observation + 2 identical candidate BankLines stays UNMATCHED and is reported ambiguous, never guessed by input order", () => {
        const observations = [
            { id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null, bankLineId: null },
        ];
        const bankLines = [
            { id: "bl1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null },
            { id: "bl2", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null },
        ];
        const result = reconcileObservations(observations, bankLines);
        assert.deepEqual(result.links, []);
        assert.equal(result.ambiguous.length, 1);
        assert.deepEqual(result.ambiguous[0].observationIds, ["obs1"]);
        assert.deepEqual(result.ambiguous[0].bankLineIds.sort(), ["bl1", "bl2"]);
    });

    await t.test("EQUAL cardinality (a statement-first 2x2 of two identical purchases) is paired by sorted order, not left to block the world", () => {
        // Codex PR #443 gate round 33, finding 2. Two legitimate identical
        // purchases arriving statement-first used to sit ambiguous forever,
        // and that one group withheld the nightly pull's freshness stamp —
        // which suppressed every owner's chase cards indefinitely.
        //
        // Deliberately fed in REVERSE order on both sides, so a pairing that
        // fell out of input order would produce obs2->bl2 / obs1->bl1 and this
        // test would catch it.
        const observations = [
            { id: "obs2", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null, bankLineId: null, qbTxnId: "9002" },
            { id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null, bankLineId: null, qbTxnId: "9001" },
        ];
        const bankLines = [
            { id: "bl2", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null },
            { id: "bl1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null },
        ];
        const result = reconcileObservations(observations, bankLines);
        assert.deepEqual(result.ambiguous, [], "nothing is left blocking");
        assert.deepEqual(result.links, [
            { observationId: "obs1", bankLineId: "bl1" },
            { observationId: "obs2", bankLineId: "bl2" },
        ], "sorted by qbTxnId against sorted by line id, regardless of input order");
        assert.equal(result.pairedByOrder.length, 1);
        assert.equal(result.pairedByOrder[0].basis, "paired-by-order", "the inference is recorded, not hidden");
        assert.deepEqual(result.pairedByOrder[0].pairs, result.links);
        assert.equal(result.pairedByOrder[0].account, "WTB-0723");
        assert.equal(result.pairedByOrder[0].postedDate, "2026-07-16");
    });

    await t.test("the order pairing is DETERMINISTIC: shuffling the inputs never changes the links", () => {
        const make = (obsOrder: string[], lineOrder: string[]) => reconcileObservations(
            obsOrder.map(id => ({ id, account: "A", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "P", checkNumber: null, bankLineId: null, qbTxnId: id.replace("obs", "9") })),
            lineOrder.map(id => ({ id, account: "A", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "P", checkNumber: null })),
        ).links;
        const expected = make(["obs1", "obs2", "obs3"], ["bl1", "bl2", "bl3"]);
        assert.deepEqual(make(["obs3", "obs1", "obs2"], ["bl2", "bl3", "bl1"]), expected);
        assert.deepEqual(make(["obs2", "obs3", "obs1"], ["bl3", "bl1", "bl2"]), expected);
        assert.equal(expected.length, 3);
    });

    await t.test("with no qbTxnId on either observation the id is the tiebreaker, so the sort is still total", () => {
        const observations = [
            { id: "obs2", account: "A", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "P", checkNumber: null, bankLineId: null },
            { id: "obs1", account: "A", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "P", checkNumber: null, bankLineId: null },
        ];
        const bankLines = [
            { id: "bl2", account: "A", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "P", checkNumber: null },
            { id: "bl1", account: "A", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "P", checkNumber: null },
        ];
        assert.deepEqual(reconcileObservations(observations, bankLines).links, [
            { observationId: "obs1", bankLineId: "bl1" },
            { observationId: "obs2", bankLineId: "bl2" },
        ]);
    });

    await t.test("3 identical observations + 2 identical candidate BankLines (N:N, unequal counts) is still fully ambiguous, not 2 guessed links + 1 unmatched", () => {
        const observations = [
            { id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null, bankLineId: null },
            { id: "obs2", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null, bankLineId: null },
            { id: "obs3", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null, bankLineId: null },
        ];
        const bankLines = [
            { id: "bl1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null },
            { id: "bl2", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null },
        ];
        const result = reconcileObservations(observations, bankLines);
        assert.deepEqual(result.links, []);
        assert.deepEqual(result.pairedByOrder, [], "UNEQUAL cardinality is never paired — some member must go unlinked and nothing says which");
        assert.equal(result.ambiguous.length, 1);
        assert.deepEqual(result.ambiguous[0].observationIds.sort(), ["obs1", "obs2", "obs3"]);
    });

    await t.test("a distinct match key with no candidate BankLine at all is left unmatched WITHOUT being reported ambiguous (nothing to disambiguate)", () => {
        const observations = [{ id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null, bankLineId: null }];
        const result = reconcileObservations(observations, []);
        assert.deepEqual(result, { links: [], ambiguous: [], pairedByOrder: [] });
    });

    await t.test("never matches across accounts even with the same date+amount+payee", () => {
        const observations = [{ id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null, bankLineId: null }];
        const bankLines = [{ id: "bl1", account: "WTB-8516", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "US MARKET", checkNumber: null }];
        assert.deepEqual(reconcileObservations(observations, bankLines), { links: [], ambiguous: [], pairedByOrder: [] });
    });

    await t.test("does NOT cross-match two different payees sharing account+date+amount (the Chevron/Cash App class of bug)", () => {
        const observations = [{ id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "CHEVRON", checkNumber: null, bankLineId: null }];
        const bankLines = [{ id: "bl1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "CASH APP KANDI SNYDER", checkNumber: null }];
        assert.deepEqual(reconcileObservations(observations, bankLines), { links: [], ambiguous: [], pairedByOrder: [] });
    });

    await t.test("amount+date+payee alone is not enough when a check number is present and disagrees", () => {
        const observations = [{ id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -400000, normalizedPayee: "CHECK", checkNumber: "1024", bankLineId: null }];
        const bankLines = [{ id: "bl1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -400000, normalizedPayee: "CHECK", checkNumber: "1025" }];
        assert.deepEqual(reconcileObservations(observations, bankLines), { links: [], ambiguous: [], pairedByOrder: [] });
    });

    await t.test("matches when check numbers agree, in addition to account+date+amount+payee", () => {
        const observations = [{ id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -400000, normalizedPayee: "CHECK", checkNumber: "1024", bankLineId: null }];
        const bankLines = [{ id: "bl1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -400000, normalizedPayee: "CHECK", checkNumber: "1024" }];
        assert.deepEqual(reconcileObservations(observations, bankLines), { links: [{ observationId: "obs1", bankLineId: "bl1" }], ambiguous: [], pairedByOrder: [] });
    });

    await t.test("never matches an observation with an empty normalizedPayee (the EXCEPTION case)", () => {
        const observations = [{ id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "", checkNumber: null, bankLineId: null }];
        const bankLines = [{ id: "bl1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "", checkNumber: null }];
        assert.deepEqual(reconcileObservations(observations, bankLines), { links: [], ambiguous: [], pairedByOrder: [] });
    });

    await t.test("never matches a candidate BankLine with an empty normalizedPayee", () => {
        const observations = [{ id: "obs1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "", checkNumber: null, bankLineId: null }];
        const bankLines = [{ id: "bl1", account: "WTB-0723", postedDate: "2026-07-16", amountCents: -7400, normalizedPayee: "SOMETHING", checkNumber: null }];
        assert.deepEqual(reconcileObservations(observations, bankLines), { links: [], ambiguous: [], pairedByOrder: [] });
    });
});

// ── Cross-source tier ──────────────────────────────────────────────────────
//
// REAL-SHAPED descriptors, copied from a prod snapshot: the QuickBooks memo and
// the statement line for the same transaction on the same day for the same
// amount. The exact key never matches them, which is the whole problem.

const QBO_CARD = "AMAZON MKTPL*5P8CX1MR2Amzn.combill WA C#6098DBT CRD XXXX XXXXXX XXXX1368-MISCELLANEOUS DEBIT";
const STMT_CARD = "MISCELLANEOUS DEBIT AMAZON MKTPL*5P8CX1MR2 Amzn.com/bill WA C#6098 DBT CRD 2331 10/23/26 62841368";

function qboObs(id: string, raw: string, over: Partial<{ postedDate: string; amountCents: number; checkNumber: string | null; bankLineId: string | null }> = {}) {
    return { id, account: "WTB-0723", postedDate: "2026-10-26", amountCents: -13_934, normalizedPayee: normalizePayee(raw), checkNumber: null, bankLineId: null, qbTxnId: id, rawDescriptor: raw, ...over };
}
function stmtLine(id: string, raw: string, over: Partial<{ postedDate: string; amountCents: number; checkNumber: string | null; sourceOfRecord: string }> = {}) {
    return { id, account: "WTB-0723", postedDate: "2026-10-26", amountCents: -13_934, normalizedPayee: normalizePayee(raw), checkNumber: null, rawDescriptor: raw, sourceOfRecord: "STATEMENT", ...over };
}
function crossLinks(observations: ReturnType<typeof qboObs>[], lines: ReturnType<typeof stmtLine>[], exclude?: ReadonlySet<string>) {
    return reconcileCrossSource(observations, lines, reconcileObservations(observations, lines), exclude);
}

test("crossSourceEvidence reads the auth tail and card from both formats", async t => {
    await t.test("QuickBooks masked DBT CRD and the statement agree", () => {
        assert.deepEqual(crossSourceEvidence({ rawDescriptor: QBO_CARD, checkNumber: null }, "QBO"), { checkNumber: null, authTail: "1368", cardTail: "6098" });
        assert.deepEqual(crossSourceEvidence({ rawDescriptor: STMT_CARD, checkNumber: null }, "STATEMENT"), { checkNumber: null, authTail: "1368", cardTail: "6098" });
    });
    await t.test("POS DEB glued on both ends of the QuickBooks field", () => {
        const qbo = "FLOOR AND DECOR 386FLOOR AND DECOR 38POS DEB XXXX XXXXXX XXXX9392VANCOUVER WA C#6098-MISCELLANEOUS DEBIT";
        const stmt = "MISCELLANEOUS DEBIT FLOOR AND DECOR 386 FLOOR AND DECOR 38 POS DEB 1036 10/08/26 00489392 VANCOUVER WA C#6098";
        assert.equal(crossSourceEvidence({ rawDescriptor: qbo, checkNumber: null }, "QBO").authTail, "9392");
        assert.equal(crossSourceEvidence({ rawDescriptor: stmt, checkNumber: null }, "STATEMENT").authTail, "9392");
    });
    await t.test("an alphanumeric auth QuickBooks did not mask", () => {
        const qbo = "AMAZON.COM*TW4K31GU3AMAZON.COMPOS DEB 0821 101326 00S6YIPSSEATTLE WA C#6098-MISCELLANEOUS DEBIT";
        const stmt = "MISCELLANEOUS DEBIT AMAZON.COM*TW4K31GU3 AMAZON.COM POS DEB 0821 10/13/26 00S6YIPS SEATTLE WA C#6098";
        assert.equal(crossSourceEvidence({ rawDescriptor: qbo, checkNumber: null }, "QBO").authTail, "YIPS");
        assert.equal(crossSourceEvidence({ rawDescriptor: stmt, checkNumber: null }, "STATEMENT").authTail, "YIPS");
    });
    await t.test("the foreign-transaction fee rail (Int Fee) has the same shape", () => {
        const qbo = "Hetzner OnlineInt Fee XXXX XXXXXX XXXX7227www.hetzner.c00 C# 4297-MISCELLANEOUS FEES";
        const stmt = "MISCELLANEOUS FEES Hetzner Online Int Fee 0812 10/20/26 70677227 www.hetzner.c00 C# 4297";
        assert.deepEqual(crossSourceEvidence({ rawDescriptor: qbo, checkNumber: null }, "QBO"), { checkNumber: null, authTail: "7227", cardTail: "4297" });
        assert.deepEqual(crossSourceEvidence({ rawDescriptor: stmt, checkNumber: null }, "STATEMENT"), { checkNumber: null, authTail: "7227", cardTail: "4297" });
    });
    await t.test("a descriptor with no card rail has no auth tail; a blank check number is no check number", () => {
        assert.deepEqual(crossSourceEvidence({ rawDescriptor: "SPACE AGE #202 - 1693", checkNumber: "  " }, "QBO"), { checkNumber: null, authTail: null, cardTail: null });
        assert.equal(crossSourceEvidence({ rawDescriptor: "CHECK-CHECK PAID", checkNumber: " 1036 " }, "QBO").checkNumber, "1036");
    });
    await t.test("a FULLY masked QuickBooks token is no evidence (it used to read as tail \"XXXX\")", () => {
        assert.equal(crossSourceEvidence({ rawDescriptor: "LOWES C#6098DBT CRD XXXX XXXXXX XXXXXXXX-MISCELLANEOUS DEBIT", checkNumber: null }, "QBO").authTail, null);
    });
    await t.test("an OVERLONG verbatim QuickBooks token is no evidence (it used to read its first eight)", () => {
        assert.equal(crossSourceEvidence({ rawDescriptor: "AMAZON.COMPOS DEB 0821 101326 123456789SEATTLE WA C#6098", checkNumber: null }, "QBO").authTail, null);
        assert.equal(crossSourceEvidence({ rawDescriptor: "AMAZON.COMPOS DEB 0821 101326 00S6YIPS9SEATTLE WA C#6098", checkNumber: null }, "QBO").authTail, null);
        // Control: exactly eight, glued to letters, still reads.
        assert.equal(crossSourceEvidence({ rawDescriptor: "AMAZON.COMPOS DEB 0821 101326 12345678SEATTLE WA C#6098", checkNumber: null }, "QBO").authTail, "5678");
    });
    await t.test("an OVERLONG masked token is no evidence", () => {
        assert.equal(crossSourceEvidence({ rawDescriptor: "LOWES C#6098DBT CRD XXXX XXXXXX XXXX12345-MISCELLANEOUS DEBIT", checkNumber: null }, "QBO").authTail, null);
        assert.equal(crossSourceEvidence({ rawDescriptor: "LOWES C#6098 DBT CRD 2331 10/23/26 628413689", checkNumber: null }, "STATEMENT").authTail, null);
    });
    await t.test("BY SOURCE: each side is read only with its own format", () => {
        // A statement-shaped descriptor read as QuickBooks yields nothing, and the
        // reverse too, so two statement-shaped rows can never corroborate.
        assert.equal(crossSourceEvidence({ rawDescriptor: STMT_CARD, checkNumber: null }, "QBO").authTail, null);
        assert.equal(crossSourceEvidence({ rawDescriptor: QBO_CARD, checkNumber: null }, "STATEMENT").authTail, null);
        // (A different payee, so the exact tier does not link them first.)
        assert.deepEqual(crossLinks([{ ...qboObs("q", STMT_CARD), normalizedPayee: "OTHER" }], [stmtLine("l", STMT_CARD)]).links, [], "a QBO row carrying statement text does not link");
    });
    await t.test("the stored payee keys are NOT changed by this tier", () => {
        // Option (a) would have rewritten these; the tier exists so it doesn't.
        assert.notEqual(normalizePayee(QBO_CARD), normalizePayee(STMT_CARD));
        assert.equal(normalizePayee(STMT_CARD), "MISCELLANEOUS DEBIT AMAZON MKTPL 5P8CX1MR2 AMZN.COM/BILL WA");
    });
});

test("reconcileCrossSource", async t => {
    await t.test("links a reformatted card row by its auth tail, marked as cross-source", () => {
        const observations = [qboObs("7278", QBO_CARD)];
        const lines = [stmtLine("bl-stmt", STMT_CARD)];
        assert.deepEqual(reconcileObservations(observations, lines).links, [], "the exact key cannot see it");
        assert.deepEqual(crossLinks(observations, lines), {
            links: [{ observationId: "7278", bankLineId: "bl-stmt", basis: "cross-source", evidence: "card-auth" }],
            unresolved: [],
        });
    });

    await t.test("links a check by its number", () => {
        const observations = [qboObs("7449", "CHECK-CHECK PAID", { amountCents: -340_000, checkNumber: "1036" })];
        const lines = [stmtLine("bl-chk", "CHECK PAID CHECK", { amountCents: -340_000, checkNumber: "1036" })];
        assert.deepEqual(crossLinks(observations, lines).links, [{ observationId: "7449", bankLineId: "bl-chk", basis: "cross-source", evidence: "check-number" }]);
    });

    await t.test("same date and amount but a DIFFERENT auth tail never links", () => {
        const other = STMT_CARD.replace("62841368", "62849999");
        const result = crossLinks([qboObs("7278", QBO_CARD)], [stmtLine("bl-stmt", other)]);
        assert.deepEqual(result, { links: [], unresolved: [] });
    });

    await t.test("an equal auth tail on a DIFFERENT card never links", () => {
        const otherCard = STMT_CARD.replace("C#6098", "C#8516");
        assert.deepEqual(crossLinks([qboObs("7278", QBO_CARD)], [stmtLine("bl-stmt", otherCard)]).links, []);
    });

    await t.test("different check numbers never link, even on the same date and amount", () => {
        const result = crossLinks(
            [qboObs("o", "CHECK-CHECK PAID", { checkNumber: "1036" })],
            [stmtLine("l", "CHECK PAID CHECK", { checkNumber: "1037" })],
        );
        assert.deepEqual(result.links, []);
    });

    await t.test("the date must be the same day: a tail match a day apart is not linked", () => {
        assert.deepEqual(crossLinks([qboObs("7278", QBO_CARD)], [stmtLine("bl-stmt", STMT_CARD, { postedDate: "2026-10-27" })]).links, []);
    });

    await t.test("three same-key purchases the same day pair one-to-one by tail, never by order", () => {
        // 24 HR FOOD MART, 2026-10-13, three $50.00 swipes: identical on every
        // field the exact key reads, told apart only by the auth number.
        const q = (tail: string) => `24 HR FOOD MART24 HR FOOD MARTPOS DEB XXXX XXXXXX XXXX${tail}VANCOUVER WA C#6098-MISCELLANEOUS DEBIT`;
        const s = (auth: string) => `MISCELLANEOUS DEBIT 24 HR FOOD MART 24 HR FOOD MART POS DEB 1105 10/11/26 ${auth} VANCOUVER WA C#6098`;
        const observations = [qboObs("7358", q("3728")), qboObs("7356", q("0021")), qboObs("7357", q("2799"))].map(o => ({ ...o, amountCents: -5000 }));
        const lines = [stmtLine("a", s("00842799")), stmtLine("b", s("00443728")), stmtLine("c", s("00040021"))].map(l => ({ ...l, amountCents: -5000 }));
        const expected = [
            { observationId: "7356", bankLineId: "c", basis: "cross-source", evidence: "card-auth" },
            { observationId: "7357", bankLineId: "a", basis: "cross-source", evidence: "card-auth" },
            { observationId: "7358", bankLineId: "b", basis: "cross-source", evidence: "card-auth" },
        ];
        assert.deepEqual(crossLinks(observations, lines).links, expected);
        assert.deepEqual(crossLinks([...observations].reverse(), [...lines].reverse()).links, expected, "input order changes nothing");
    });

    await t.test("a tail two lines share is not unique: nothing links, the group is reported", () => {
        const twin = STMT_CARD.replace("2331", "2332");
        const result = crossLinks([qboObs("7278", QBO_CARD)], [stmtLine("l1", STMT_CARD), stmtLine("l2", twin)]);
        assert.deepEqual(result.links, []);
        assert.deepEqual(result.unresolved, [{ account: "WTB-0723", postedDate: "2026-10-26", amountCents: -13_934, leftIds: ["7278"], rightIds: ["l1", "l2"] }]);
    });

    await t.test("rows the exact tier reported ambiguous are never settled here", () => {
        // obs "x" and both lines share an exact key (1:2, ambiguous); a tail
        // that corroborates one of them must not quietly settle that human call.
        const exactPayee = "SAME PAYEE";
        const observations = [{ ...qboObs("x", QBO_CARD), normalizedPayee: exactPayee }];
        const lines = [{ ...stmtLine("l1", STMT_CARD), normalizedPayee: exactPayee }, { ...stmtLine("l2", "OTHER"), normalizedPayee: exactPayee }];
        const exact = reconcileObservations(observations, lines);
        assert.equal(exact.ambiguous.length, 1);
        assert.deepEqual(reconcileCrossSource(observations, lines, exact), { links: [], unresolved: [] });
    });

    await t.test("idempotent: a linked observation, or a line already claimed, yields nothing on the rerun", () => {
        assert.deepEqual(crossLinks([qboObs("7278", QBO_CARD, { bankLineId: "bl-stmt" })], [stmtLine("bl-stmt", STMT_CARD)]).links, []);
        assert.deepEqual(crossLinks([qboObs("7278", QBO_CARD)], []).links, [], "the route never offers a claimed line as a candidate");
    });

    await t.test("an empty payee is still not an identity", () => {
        const observations = [{ ...qboObs("7278", QBO_CARD), normalizedPayee: "" }];
        assert.deepEqual(crossLinks(observations, [stmtLine("bl-stmt", STMT_CARD)]).links, []);
    });

    await t.test("only STATEMENT-sourced lines are candidates; a missing source fails closed", () => {
        assert.deepEqual(crossLinks([qboObs("7278", QBO_CARD)], [stmtLine("bl-qbo", STMT_CARD, { sourceOfRecord: "QBO" })]).links, []);
        const unsourced = { ...stmtLine("bl-x", STMT_CARD), sourceOfRecord: undefined };
        assert.deepEqual(reconcileCrossSource([qboObs("7278", QBO_CARD)], [unsourced], { links: [], ambiguous: [], pairedByOrder: [] }).links, []);
    });

    await t.test("a restatement conflict is never linked by this tier", () => {
        const conflicts = new Set(["7278"]);
        assert.deepEqual(crossLinks([qboObs("7278", QBO_CARD)], [stmtLine("bl-stmt", STMT_CARD)], conflicts).links, []);
        // The same observation id outside the set still links (control).
        assert.equal(crossLinks([qboObs("7278", QBO_CARD)], [stmtLine("bl-stmt", STMT_CARD)], new Set(["9999"])).links.length, 1);
    });
});

test("computeQboLineContentHash", async t => {
    await t.test("is deterministic for identical input", () => {
        const line = { postedDate: "2026-07-16", amountCents: -7400, rawDescriptor: "US MARKET", checkNumber: null };
        assert.equal(computeQboLineContentHash(line), computeQboLineContentHash({ ...line }));
    });

    await t.test("changes when any field changes", () => {
        const base = { postedDate: "2026-07-16", amountCents: -7400, rawDescriptor: "US MARKET", checkNumber: null };
        assert.notEqual(computeQboLineContentHash(base), computeQboLineContentHash({ ...base, amountCents: -7401 }));
        assert.notEqual(computeQboLineContentHash(base), computeQboLineContentHash({ ...base, postedDate: "2026-07-17" }));
        assert.notEqual(computeQboLineContentHash(base), computeQboLineContentHash({ ...base, rawDescriptor: "OTHER" }));
        assert.notEqual(computeQboLineContentHash(base), computeQboLineContentHash({ ...base, checkNumber: "1024" }));
    });

    await t.test("Codex round-3 defect 7b: leading/trailing/collapsed whitespace in rawDescriptor does not change the hash", () => {
        const base = { postedDate: "2026-07-16", amountCents: -7400, rawDescriptor: "US MARKET", checkNumber: null };
        assert.equal(computeQboLineContentHash(base), computeQboLineContentHash({ ...base, rawDescriptor: "  US MARKET  " }));
        assert.equal(computeQboLineContentHash(base), computeQboLineContentHash({ ...base, rawDescriptor: "US  MARKET" }));
        assert.equal(computeQboLineContentHash(base), computeQboLineContentHash({ ...base, rawDescriptor: "US\tMARKET" }));
    });

    await t.test("Codex round-3 defect 7b: an empty-string checkNumber hashes identically to null", () => {
        const base = { postedDate: "2026-07-16", amountCents: -7400, rawDescriptor: "US MARKET", checkNumber: null };
        assert.equal(computeQboLineContentHash(base), computeQboLineContentHash({ ...base, checkNumber: "" }));
        assert.equal(computeQboLineContentHash(base), computeQboLineContentHash({ ...base, checkNumber: "   " }));
    });

    await t.test("a genuinely different descriptor or check number still changes the hash despite normalization", () => {
        const base = { postedDate: "2026-07-16", amountCents: -7400, rawDescriptor: "US MARKET", checkNumber: null };
        assert.notEqual(computeQboLineContentHash(base), computeQboLineContentHash({ ...base, rawDescriptor: "LOWES" }));
        assert.notEqual(computeQboLineContentHash(base), computeQboLineContentHash({ ...base, checkNumber: "1024" }));
    });
});

test("validateStatementSemantics", async t => {
    const base = {
        periodStart: "2026-07-01",
        periodEnd: "2026-07-31",
        openingCents: 100000,
        closingCents: 92600,
        lines: [{ postedDate: "2026-07-16", amountCents: -7400 }],
    };

    await t.test("passes when every line is inside the period and the balance reconciles", () => {
        assert.deepEqual(validateStatementSemantics(base), []);
    });

    await t.test("flags a line dated before periodStart", () => {
        const failures = validateStatementSemantics({ ...base, lines: [{ postedDate: "2026-06-30", amountCents: -7400 }] });
        assert.equal(failures.length, 1);
        assert.equal(failures[0].reason, "line-date-outside-period");
        assert.equal(failures[0].index, 0);
    });

    await t.test("flags a line dated after periodEnd", () => {
        const failures = validateStatementSemantics({ ...base, lines: [{ postedDate: "2026-08-01", amountCents: -7400 }] });
        assert.equal(failures.length, 1);
        assert.equal(failures[0].reason, "line-date-outside-period");
    });

    await t.test("flags openingCents + sum(lines) !== closingCents", () => {
        const failures = validateStatementSemantics({ ...base, closingCents: 92601 });
        assert.equal(failures.length, 1);
        assert.equal(failures[0].reason, "balance-mismatch");
    });

    await t.test("reports both an out-of-period line AND a balance mismatch in one pass", () => {
        const failures = validateStatementSemantics({
            ...base,
            closingCents: 92601,
            lines: [{ postedDate: "2026-08-15", amountCents: -7400 }],
        });
        assert.equal(failures.length, 2);
        assert.deepEqual(failures.map(f => f.reason).sort(), ["balance-mismatch", "line-date-outside-period"]);
    });
});

test("validateRefundEventSigns", async t => {
    await t.test("accepts a debit original + a credit refund", () => {
        assert.deepEqual(validateRefundEventSigns({ amountCents: -7400 }, { amountCents: 7400 }), { ok: true });
    });

    await t.test("accepts null on either side (not yet linked)", () => {
        assert.deepEqual(validateRefundEventSigns(null, null), { ok: true });
        assert.deepEqual(validateRefundEventSigns({ amountCents: -7400 }, null), { ok: true });
        assert.deepEqual(validateRefundEventSigns(null, { amountCents: 7400 }), { ok: true });
    });

    await t.test("rejects a credit (or zero) originalBankLineId", () => {
        const result = validateRefundEventSigns({ amountCents: 7400 }, null);
        assert.equal(result.ok, false);
        const result2 = validateRefundEventSigns({ amountCents: 0 }, null);
        assert.equal(result2.ok, false);
    });

    await t.test("rejects a debit (or zero) refundBankLineId", () => {
        const result = validateRefundEventSigns(null, { amountCents: -7400 });
        assert.equal(result.ok, false);
        const result2 = validateRefundEventSigns(null, { amountCents: 0 });
        assert.equal(result2.ok, false);
    });

    await t.test("rejects a fully swapped pairing (both sides wrong)", () => {
        const result = validateRefundEventSigns({ amountCents: 7400 }, { amountCents: -7400 });
        assert.equal(result.ok, false);
    });
});
