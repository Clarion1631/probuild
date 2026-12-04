import assert from "node:assert/strict";
import test from "node:test";
import {
    CROSS_SOURCE_EXACT_CLAIM,
    CROSS_SOURCE_NOT_UNIQUE,
    STALE_RECONCILE_PLAN,
    pairStillMatches,
    guardAndLinkObservation,
    lockBankLineIdentity,
    toExpectedSnapshot,
    type ExpectedMatchKey,
    type GuardTxClient,
    type GuardedReconcileLink,
} from "../src/lib/bank-reconcile-guard";
import { normalizePayee, reconcileObservations } from "../src/lib/bank-ledger";

interface ObsRow { id: string; account: string; source: string; bankLineId: string | null; amountCents: number; rawDescriptor: string | null; checkNumber: string | null; postedDate: string }
interface LineRow { id: string; account: string; amountCents: number; normalizedPayee: string; checkNumber: string | null; postedDate: string; rawDescriptor?: string | null; sourceOfRecord?: string }
interface PeerObs { id: string; rawDescriptor: string | null; checkNumber: string | null }
interface PeerLine { id: string; normalizedPayee: string; rawDescriptor: string | null; checkNumber: string | null; sourceOfRecord?: string }

function fakeTx(state: { obs: ObsRow | null; line: LineRow | null; claimed?: boolean; peerObservations?: PeerObs[]; peerLines?: PeerLine[] }) {
    const calls: { kind: string; sql?: string; args?: unknown }[] = [];
    const tx = {
        $executeRaw: async (s: TemplateStringsArray, ...v: unknown[]) => { calls.push({ kind: "exec", sql: s.join("?"), args: v }); },
        $queryRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
            const sql = s.join("?");
            calls.push({ kind: "query", sql, args: v });
            // The cross-source uniqueness re-check: its two slot reads.
            // Lines first: that query's NOT EXISTS also names "BankLineObservation".
            if (sql.includes('"amountCents" =') && sql.includes('FROM "BankLine" bl')) return state.peerLines ?? [];
            if (sql.includes('"amountCents" =') && sql.includes('FROM "BankLineObservation"')) return state.peerObservations ?? [];
            if (sql.includes('FROM "BankLineObservation"') && sql.includes("FOR UPDATE")) return state.obs ? [state.obs] : [];
            if (sql.includes('FROM "BankLine"') && sql.includes("FOR UPDATE")) return state.line ? [state.line] : [];
            if (sql.includes('"bankLineId" =')) return state.claimed ? [{ id: "other" }] : [];
            return [];
        },
        bankLineObservation: {
            updateMany: async (args: { where: { id: string; bankLineId: null }; data: { bankLineId: string } }) => {
                calls.push({ kind: "update", args });
                if (state.obs && state.obs.id === args.where.id && state.obs.bankLineId === null) { state.obs.bankLineId = args.data.bankLineId; return { count: 1 }; }
                return { count: 0 };
            },
        },
    };
    return { calls, tx: tx as unknown as GuardTxClient };
}

const key: ExpectedMatchKey = { account: "WTB-0723", postedDate: "2026-09-02", amountCents: -12345, normalizedPayee: normalizePayee("HOME DEPOT #1234"), checkNumber: null };
function obs(overrides: Partial<ObsRow> = {}): ObsRow {
    return { id: "obs-1", account: key.account, source: "QBO_REGISTER", bankLineId: null, amountCents: key.amountCents, rawDescriptor: "HOME DEPOT #1234", checkNumber: null, postedDate: key.postedDate, ...overrides };
}
function line(overrides: Partial<LineRow> = {}): LineRow {
    return { id: "bl-1", account: key.account, amountCents: key.amountCents, normalizedPayee: key.normalizedPayee, checkNumber: null, postedDate: key.postedDate, ...overrides };
}
function link(overrides: Partial<GuardedReconcileLink> = {}): GuardedReconcileLink {
    return { observationId: "obs-1", bankLineId: "bl-1", expectedObservation: toExpectedSnapshot(key), expectedBankLine: toExpectedSnapshot(key), ...overrides } as GuardedReconcileLink;
}

test("reconcile guard: unchanged pair is locked FOR UPDATE, re-verified, and linked", async () => {
    const state = { obs: obs(), line: line() };
    const { tx, calls } = fakeTx(state);
    assert.deepEqual(await guardAndLinkObservation(tx, link()), { ok: true });
    assert.equal(state.obs.bankLineId, "bl-1");
    const forUpdate = calls.filter(c => c.kind === "query" && c.sql?.includes("FOR UPDATE"));
    assert.equal(forUpdate.length, 2, "both rows locked before the write");
    assert.ok(calls.findIndex(c => c.kind === "update") > calls.findIndex(c => c.sql?.includes('"bankLineId" =')), "claim check precedes the CAS");
});

test("reconcile guard: an observation whose descriptor moved after planning is refused as a stale plan", async () => {
    const state = { obs: obs({ rawDescriptor: "CHEVRON 0123" }), line: line() };
    const { tx, calls } = fakeTx(state);
    assert.deepEqual(await guardAndLinkObservation(tx, link()), { ok: false, reason: STALE_RECONCILE_PLAN });
    assert.equal(state.obs.bankLineId, null);
    assert.equal(calls.some(c => c.kind === "update"), false);
});

test("reconcile guard: an observation whose date was refreshed after planning is refused", async () => {
    const state = { obs: obs({ postedDate: "2026-09-03" }), line: line() };
    const { tx } = fakeTx(state);
    assert.deepEqual(await guardAndLinkObservation(tx, link()), { ok: false, reason: STALE_RECONCILE_PLAN });
    assert.equal(state.obs.bankLineId, null);
});

test("reconcile guard: a candidate whose payee or amount moved after planning is refused", async () => {
    for (const moved of [line({ normalizedPayee: "lowes" }), line({ amountCents: -12346 })]) {
        const state = { obs: obs(), line: moved };
        const { tx } = fakeTx(state);
        assert.deepEqual(await guardAndLinkObservation(tx, link()), { ok: false, reason: STALE_RECONCILE_PLAN });
        assert.equal(state.obs.bankLineId, null);
    }
});

test("reconcile guard: already-linked observation and already-claimed candidate are refused, no stale link", async () => {
    const linked = { obs: obs({ bankLineId: "bl-elsewhere" }), line: line() };
    assert.deepEqual(await guardAndLinkObservation(fakeTx(linked).tx, link()), { ok: false, reason: "observation-already-linked" });
    assert.equal(linked.obs.bankLineId, "bl-elsewhere");

    const claimed = { obs: obs(), line: line(), claimed: true };
    assert.deepEqual(await guardAndLinkObservation(fakeTx(claimed).tx, link()), { ok: false, reason: "bank-line-already-claimed" });
    assert.equal(claimed.obs.bankLineId, null);
});

test("reconcile guard: a link without expected snapshots fails closed; a vanished row fails closed", async () => {
    const state = { obs: obs(), line: line() };
    const { tx, calls } = fakeTx(state);
    assert.deepEqual(await guardAndLinkObservation(tx, { observationId: "obs-1", bankLineId: "bl-1" }), { ok: false, reason: STALE_RECONCILE_PLAN });
    assert.equal(calls.length, 0, "no queries at all without a snapshot");
    assert.deepEqual(await guardAndLinkObservation(fakeTx({ obs: null, line: line() }).tx, link()), { ok: false, reason: STALE_RECONCILE_PLAN });
});

test("reconcile guard: identity lock is a transaction-scoped advisory lock", async () => {
    const { tx, calls } = fakeTx({ obs: null, line: null });
    await lockBankLineIdentity(tx);
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql ?? "", /pg_advisory_xact_lock/);
});


test("reconcile guard preserves planner check-number rules including asymmetric nulls", () => {
    for (const left of [null, "101", "102"]) for (const right of [null, "101", "102"]) {
        const observation = { ...key, id: "obs-1", bankLineId: null, checkNumber: left };
        const candidate = { ...key, id: "bl-1", checkNumber: right };
        const planned = reconcileObservations([observation], [candidate]);
        assert.equal(pairStillMatches(observation, candidate), planned.links.length === 1, `check ${left} / ${right}`);
    }
});

// ── The cross-source branch ─────────────────────────────────────────────────

const QBO_CARD = "AMAZON MKTPL*5P8CX1MR2Amzn.combill WA C#6098DBT CRD XXXX XXXXXX XXXX1368-MISCELLANEOUS DEBIT";
const STMT_CARD = "MISCELLANEOUS DEBIT AMAZON MKTPL*5P8CX1MR2 Amzn.com/bill WA C#6098 DBT CRD 2331 08/31/26 62841368";
const obsKey: ExpectedMatchKey = { ...key, normalizedPayee: normalizePayee(QBO_CARD) };
const lineKey: ExpectedMatchKey = { ...key, normalizedPayee: normalizePayee(STMT_CARD) };
function crossState(lineRaw = STMT_CARD, over: { peerObservations?: PeerObs[]; peerLines?: PeerLine[]; sourceOfRecord?: string } = {}) {
    return {
        obs: obs({ rawDescriptor: QBO_CARD }),
        line: line({ normalizedPayee: lineKey.normalizedPayee, rawDescriptor: lineRaw, sourceOfRecord: over.sourceOfRecord ?? "STATEMENT" }),
        peerObservations: over.peerObservations,
        peerLines: over.peerLines,
    };
}
const crossLink = () => link({ basis: "cross-source", expectedObservation: obsKey, expectedBankLine: lineKey });

test("reconcile guard: a cross-source link is re-verified by the cross-source rule and linked", async () => {
    const state = crossState();
    const result = await guardAndLinkObservation(fakeTx(state).tx, link({ basis: "cross-source", expectedObservation: obsKey, expectedBankLine: lineKey }));
    assert.deepEqual(result, { ok: true });
    assert.equal(state.obs.bankLineId, "bl-1");
});

test("reconcile guard: a cross-source link whose line's auth number moved after planning is refused", async () => {
    // normalizePayee strips the auth number, so the snapshot alone cannot see
    // this move; re-reading the rule from the CURRENT text is what catches it.
    const state = crossState(STMT_CARD.replace("62841368", "62849999"));
    const { tx, calls } = fakeTx(state);
    assert.deepEqual(await guardAndLinkObservation(tx, link({ basis: "cross-source", expectedObservation: obsKey, expectedBankLine: lineKey })), { ok: false, reason: STALE_RECONCILE_PLAN });
    assert.equal(state.obs.bankLineId, null);
    assert.equal(calls.some(c => c.kind === "update"), false);
});

test("reconcile guard: an UNMARKED link never gets the cross-source rule", async () => {
    const state = crossState();
    assert.deepEqual(await guardAndLinkObservation(fakeTx(state).tx, link({ expectedObservation: obsKey, expectedBankLine: lineKey })), { ok: false, reason: STALE_RECONCILE_PLAN });
    assert.equal(state.obs.bankLineId, null);
});

test("reconcile guard: a cross-source link to a line that is no longer statement-sourced is refused", async () => {
    const state = crossState(STMT_CARD, { sourceOfRecord: "QBO" });
    assert.deepEqual(await guardAndLinkObservation(fakeTx(state).tx, crossLink()), { ok: false, reason: STALE_RECONCILE_PLAN });
    assert.equal(state.obs.bankLineId, null);
});

test("reconcile guard: UNIQUENESS is re-checked under the lock, on both sides", async t => {
    await t.test("a second free statement line that corroborates the observation appeared: skipped, reported", async () => {
        const state = crossState(STMT_CARD, { peerLines: [{ id: "bl-2", normalizedPayee: "SOMETHING", rawDescriptor: STMT_CARD.replace("2331", "2332"), checkNumber: null, sourceOfRecord: "STATEMENT" }] });
        const { tx, calls } = fakeTx(state);
        assert.deepEqual(await guardAndLinkObservation(tx, crossLink()), { ok: false, reason: CROSS_SOURCE_NOT_UNIQUE });
        assert.equal(state.obs.bankLineId, null);
        assert.equal(calls.some(c => c.kind === "update"), false);
    });
    await t.test("a second unlinked observation that corroborates the line appeared: skipped, reported", async () => {
        const state = crossState(STMT_CARD, { peerObservations: [{ id: "obs-2", rawDescriptor: QBO_CARD, checkNumber: null }] });
        assert.deepEqual(await guardAndLinkObservation(fakeTx(state).tx, crossLink()), { ok: false, reason: CROSS_SOURCE_NOT_UNIQUE });
        assert.equal(state.obs.bankLineId, null);
    });
    await t.test("another observation now carries the line's EXACT key: the exact tier's claim wins", async () => {
        const state = crossState(STMT_CARD, { peerObservations: [{ id: "obs-2", rawDescriptor: STMT_CARD, checkNumber: null }] });
        assert.deepEqual(await guardAndLinkObservation(fakeTx(state).tx, crossLink()), { ok: false, reason: CROSS_SOURCE_EXACT_CLAIM });
    });
    await t.test("another free line now carries the observation's EXACT key: the exact tier's claim wins", async () => {
        const state = crossState(STMT_CARD, { peerLines: [{ id: "bl-2", normalizedPayee: obsKey.normalizedPayee, rawDescriptor: "ANYTHING", checkNumber: null, sourceOfRecord: "STATEMENT" }] });
        assert.deepEqual(await guardAndLinkObservation(fakeTx(state).tx, crossLink()), { ok: false, reason: CROSS_SOURCE_EXACT_CLAIM });
    });
    await t.test("a free NON-statement line with the observation's exact key is a claim too", async () => {
        const state = crossState(STMT_CARD, { peerLines: [{ id: "bl-qbo", normalizedPayee: obsKey.normalizedPayee, rawDescriptor: QBO_CARD, checkNumber: null, sourceOfRecord: "QBO" }] });
        const { tx, calls } = fakeTx(state);
        assert.deepEqual(await guardAndLinkObservation(tx, crossLink()), { ok: false, reason: CROSS_SOURCE_EXACT_CLAIM });
        assert.equal(state.obs.bankLineId, null);
        const lineRead = calls.find(c => c.sql?.includes('FROM "BankLine" bl'));
        assert.doesNotMatch(lineRead?.sql ?? "", /"sourceOfRecord" = 'STATEMENT'/, "the peer read covers every source");
    });
    await t.test("a free NON-statement line that only corroborates does not block (tier 2 never pairs with it)", async () => {
        const state = crossState(STMT_CARD, { peerLines: [{ id: "bl-qbo", normalizedPayee: "OTHER", rawDescriptor: STMT_CARD.replace("2331", "2332"), checkNumber: null, sourceOfRecord: "QBO" }] });
        assert.deepEqual(await guardAndLinkObservation(fakeTx(state).tx, crossLink()), { ok: true });
    });
    await t.test("peers that neither corroborate nor share a key do not block the link (control)", async () => {
        const state = crossState(STMT_CARD, {
            peerObservations: [{ id: "obs-2", rawDescriptor: QBO_CARD.replace("XXXX1368", "XXXX5555"), checkNumber: null }],
            peerLines: [{ id: "bl-2", normalizedPayee: "OTHER", rawDescriptor: STMT_CARD.replace("62841368", "62845555"), checkNumber: null, sourceOfRecord: "STATEMENT" }],
        });
        assert.deepEqual(await guardAndLinkObservation(fakeTx(state).tx, crossLink()), { ok: true });
        assert.equal(state.obs.bankLineId, "bl-1");
    });
    await t.test("an EXACT-basis link never runs the slot reads", async () => {
        const { tx, calls } = fakeTx({ obs: obs(), line: line() });
        assert.deepEqual(await guardAndLinkObservation(tx, link()), { ok: true });
        assert.equal(calls.some(c => c.sql?.includes('"amountCents" =')), false);
    });
});

test("reconcile guard: the guard's SELECT reads the line's descriptor the cross-source rule needs", async () => {
    const { tx, calls } = fakeTx(crossState());
    await guardAndLinkObservation(tx, link({ basis: "cross-source", expectedObservation: obsKey, expectedBankLine: lineKey }));
    const lineSelect = calls.find(c => c.sql?.includes('FROM "BankLine"') && c.sql.includes("FOR UPDATE"));
    assert.match(lineSelect?.sql ?? "", /"rawDescriptor"/);
});

test("reconcile guard accepts unchanged deterministic duplicate pairings", async () => {
    const observations = ["obs-b", "obs-a"].map((id, i) => ({ ...key, id, bankLineId: null, qbTxnId: i === 0 ? "20" : "10" }));
    const candidates = ["bl-b", "bl-a"].map(id => ({ ...key, id }));
    const planned = reconcileObservations(observations, candidates);
    assert.equal(planned.pairedByOrder.length, 1);
    assert.equal(planned.links.length, 2);
    const linked = new Set<string>();
    for (const pair of planned.links) {
        const state = { obs: obs({ id: pair.observationId }), line: line({ id: pair.bankLineId }) };
        const result = await guardAndLinkObservation(fakeTx(state).tx, { ...pair, expectedObservation: key, expectedBankLine: key });
        assert.deepEqual(result, { ok: true });
        assert.equal(state.obs.bankLineId, pair.bankLineId);
        linked.add(pair.bankLineId);
    }
    assert.equal(linked.size, 2);
});
