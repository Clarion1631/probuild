import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { isCronAuthorized } from "@/lib/cron-auth";
import { releaseLease, takeLease } from "@/lib/cron-lease";
import { withCronHeartbeat } from "@/lib/cron-heartbeat";
import {
    BANK_PULL_LAST_SUCCESS_KEY,
    BANK_PULL_AMBIGUOUS_KEY,
    BANK_PULL_QUARANTINE_ACCEPTED_KEY,
    BANK_PULL_QUARANTINE_KEY,
    BANK_PULL_CONFLICT_KEY,
    BANK_PULL_SPLIT_MANIFEST_KEY,
    type BankPullConflictEntry,
    outstandingQuarantine,
    parseAcceptedQuarantine,
    parseBankPullConflicts,
    parseQuarantine,
    BANK_PULL_AMBIGUOUS_STALE_KEY,
    BANK_PULL_BLOCKED_REASON_KEY,
    BANK_PULL_UNCERTIFIED_KEY,
    BANK_PULL_UNCLEARED_KEY,
    uncertifiedWindowValue,
} from "@/lib/pipeline-health";
import { getFreshQBTokens } from "@/lib/quickbooks-payments";
import { fetchBankRegister } from "@/lib/qbo-bank-register";
import {
    BANK_REGISTER_ACCOUNT,
    type PullWindowState,
    BANK_REGISTER_PULL_DAYS,
    isYmd,
    REGISTER_WINDOW_DAYS,
    registerWindowStart,
    runBankRegisterPull,
    type BankRegisterIngestLine,
    type BankRegisterIngestResult,
    type QboRestatementConflict,
    type QuarantinedTxn,
} from "@/lib/bank-register-pull";
import { BANK_LINE_IDENTITY_LOCK, BANK_LINE_MINT_FLOOR_ENV, POSSIBLE_TWIN_DAYS, bankLineIdentityPayee, parseMintFloor, planQboMint } from "@/lib/bank-line-mint";
import { bumpBankLedgerEpoch } from "@/lib/bank-ledger-epoch";
import { bankLedgerIngestHandlers } from "@/app/api/integrations/bank-ledger/ingest/route";
import { ambiguousGroupKey, bankLedgerReconcileHandlers } from "@/app/api/integrations/bank-ledger/reconcile/route";

/**
 * A manifest this run could not read AND validate. Fatal by design: see
 * `loadSplitManifest` below.
 */
/**
 * The health reason a run reports when it could not read its own split
 * manifest. Named once, so the route, the probe and the digest cannot drift.
 */
export const MANIFEST_UNREADABLE_REASON = "bank-manifest-unreadable";

/** Quarantine state this run could not read, or could not trust. */
export const QUARANTINE_UNREADABLE_REASON = "bank-quarantine-unreadable";
/** Quarantine state this run could not persist. */
export const QUARANTINE_UNWRITABLE_REASON = "bank-quarantine-unwritable";

/**
 * The restatement record this run could not read, or could not persist.
 *
 * Either one means "we do not know which stored observations QuickBooks has
 * since changed" — and that is exactly the state in which the mint exclusion
 * cannot be enforced. So unlike an outstanding restatement (which is reported
 * and lets the pipeline move), a broken STORE blocks the freshness stamp. It is
 * infrastructure failing, not a QuickBooks edit, so this does not recreate the
 * freeze it replaces.
 */
export const CONFLICT_UNREADABLE_REASON = "bank-conflict-unreadable";
export const CONFLICT_UNWRITABLE_REASON = "bank-conflict-unwritable";
/**
 * More restatements in one run than a human could have made.
 *
 * Deliberately NOT fatal to the run any more — the batches all ran and every
 * clean line landed — but it holds the mint and the freshness stamp, so it is a
 * blocked reason a person can see immediately rather than `bank-pull-stale`
 * thirty-six hours later.
 */
export const CONFLICT_FLOOD_REASON = "conflict-flood";

class SplitManifestUnreadableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SplitManifestUnreadableError";
    }
}

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Nightly QBO POSTED-register pull (Phase 2 prerequisite / risk 1).
 *
 * Until this existed, `BankLine` only ever filled from a monthly statement
 * import and QBO register rows only arrived when a human ran
 * `scripts/post-qbo-register.mjs` from a laptop. The missing-receipt matcher's
 * whole input is the bank ledger, so a chase request could be weeks late. This
 * runs at 02:00 UTC — BEFORE `/api/cron/receipt-requests` (10:00 UTC) — so the
 * matcher always sees last night's posted register.
 *
 * WHAT IT DOES NOT SEE (Codex PR #443 gate round 37, finding 1). The source is
 * the QuickBooks General Ledger report: transactions QuickBooks has POSTED to
 * the account. A charge sitting in the bank feed unposted — pending, excluded,
 * or never matched — is absent from that report, so this pull cannot ingest it
 * and the mint cannot create a line for it. The statement import (daily WTB CSV, decision 3 as amended 2026-09-02)
 * remains the source of record for those, and its freshness is reported
 * separately (`newestStatementPostedDate`) so a healthy run of THIS cron can
 * never read as a current statement import.
 *
 * It goes through the SAME ingest and reconcile code the script used
 * (`bankLedgerIngestHandlers.handleQboRegister` /
 * `bankLedgerReconcileHandlers.runReconcile`), not a copy: the identity rule,
 * the in-request duplicate check, the 409-on-restatement contract, and the
 * chunked savepoint writes are all one implementation. Re-running over an
 * overlapping window creates zero rows.
 *
 * OVERLAP SAFETY: `pg_try_advisory_xact_lock` in one short claim transaction
 * (pgbouncer forbids session-scoped advisory locks — see
 * review-alert-rollout.ts). A run that can't take the lock returns
 * `{skipped:"locked"}` rather than racing.
 */

const CLAIM_LOCK_KEY = "bank-register-pull";

/**
 * How long one pull owns the job. Comfortably longer than a maxDuration=60 run
 * plus its QBO round trips, short enough that a crashed run does not block
 * tomorrow night.
 */
const RUN_LEASE_MS = 20 * 60_000;

/**
 * Outer wall-clock budget across fetch + ingest + reconcile + mint.
 * `maxDuration` is 60s; stopping at 50 leaves room to persist the window state
 * and return a real answer instead of being killed with nothing recorded.
 */
const PULL_BUDGET_MS = 50_000;

/** Where the pull window's high-water mark and last deep sweep live. */
const WINDOW_STATE_KEY = "bankRegisterPullWindow";

/**
 * READ ONE STORED FIELD, OR DROP IT (Codex PR #443 gate round 36, finding 5).
 *
 * Every date in this state is a `YYYY-MM-DD` the planner does arithmetic on.
 * A `typeof === "string"` check let anything through, and the two failure modes
 * are opposite and both bad: a bad `highWater` makes `Date.parse` return NaN,
 * so the planned window is `NaN..NaN` and the run throws on every invocation;
 * a bad `lastFullSweep` is worse for being quiet — `todayMs - NaN >= 7 days` is
 * FALSE, so the deep sweep reads as "not due" and is suppressed forever.
 *
 * Dropping the field is the fallback in both directions, because for every one
 * of them "unknown" means WIDER: no mark plans the full lookback, no sweep date
 * makes the deep sweep due, and no continuation point re-reads the window from
 * the top through an idempotent ingest.
 */
function readStoredYmd(value: unknown, field: string, dropped: string[]): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value === "string" && isYmd(value)) return value;
    dropped.push(field);
    return null;
}

async function readWindowState(): Promise<PullWindowState> {
    try {
        const row = await prisma.automationSetting.findUnique({ where: { key: WINDOW_STATE_KEY } });
        if (!row?.value) return { highWater: null, lastFullSweep: null, continueAfter: null, uncertifiedBounds: null };
        const parsed = JSON.parse(row.value) as Partial<PullWindowState>;
        const resume = parsed.continueAfter;
        const retry = parsed.retryPending;
        const uncertified = parsed.uncertifiedBounds;
        // Named once, at the end, rather than a line per field: an operator
        // needs to know the state was repaired and which part of it was lost,
        // and one warning per run is what makes that findable instead of noise.
        const dropped: string[] = [];
        const state: PullWindowState = {
            highWater: readStoredYmd(parsed.highWater, "highWater", dropped),
            lastFullSweep: readStoredYmd(parsed.lastFullSweep, "lastFullSweep", dropped),
            // THE WHOLE MARKER, or none of it. A resume point with an unusable
            // date cannot be placed in the (postedDate, qbTxnId) order the split
            // relies on, and half of one would silently discard the rows before
            // it — the exact backdate loss `splitAtCursor` exists to prevent.
            // Discarded, never fatal: the window is simply re-read from the top,
            // which the ingest is idempotent under.
            continueAfter: resume
                && typeof resume.postedDate === "string" && isYmd(resume.postedDate)
                && typeof resume.qbTxnId === "string" && resume.qbTxnId !== ""
                ? { postedDate: resume.postedDate, qbTxnId: resume.qbTxnId }
                : (resume ? (dropped.push("continueAfter"), null) : null),
            mintRemainingCursor: typeof parsed.mintRemainingCursor === "string" ? parsed.mintRemainingCursor : null,
            // VALIDATED FIELD BY FIELD, and dropped whole if any part is
            // unusable. A half-read marker would re-plan the pull over bounds
            // that are not a window, and an unreadable `attempts` would make the
            // retry unbounded — both worse than having no marker at all.
            retryPending: retry
                && isYmd(retry.startDate) && isYmd(retry.endDate)
                && typeof retry.reason === "string"
                && Number.isInteger(retry.attempts) && retry.attempts > 0
                ? { startDate: retry.startDate, endDate: retry.endDate, reason: retry.reason, attempts: retry.attempts }
                : null,
            // SAME ALL-OR-NOTHING RULE as the retry marker, and for a sharper
            // reason: this one WITHHOLDS the freshness stamp and widens every
            // future window. A half-read pair of bounds would either hold the
            // stamp down forever over dates that are not a window, or — worse —
            // read as "nothing outstanding" and certify days nobody pulled.
            uncertifiedBounds: uncertified
                && isYmd(uncertified.startDate) && isYmd(uncertified.endDate)
                && uncertified.startDate <= uncertified.endDate
                ? { startDate: uncertified.startDate, endDate: uncertified.endDate }
                : null,
            // An INSTANT, not a calendar day, and only used to say how long a
            // hole has been open — so an unparseable one is dropped and the next
            // failing run re-stamps it as "since now". Keeping a bad value would
            // report an age no human could read.
            uncertifiedSince: typeof parsed.uncertifiedSince === "string" && Number.isFinite(Date.parse(parsed.uncertifiedSince))
                ? parsed.uncertifiedSince
                : (typeof parsed.uncertifiedSince === "string" ? (dropped.push("uncertifiedSince"), null) : null),
            // A count, and only a POSITIVE one is a backlog. Anything else —
            // absent, zero, negative, a string written by an older build — is
            // "nothing outstanding", which is the reading that cannot wedge the
            // continuation pass on forever.
            reconcileRemaining: Number.isFinite(parsed.reconcileRemaining) && (parsed.reconcileRemaining as number) > 0
                ? (parsed.reconcileRemaining as number)
                : null,
            stampPending: parsed.stampPending === true,
            continuationPending: parsed.continuationPending === true,
            continuationReason: typeof parsed.continuationReason === "string" ? parsed.continuationReason : null,
        };
        if (dropped.length > 0) {
            console.warn("[cron/bank-register-pull] dropped unusable window-state fields", dropped.join(","));
        }
        return state;
    } catch {
        // A corrupt or unreadable state is "we know nothing", which plans the
        // widest safe window — never a narrow one built on a bad mark.
        return { highWater: null, lastFullSweep: null, continueAfter: null, uncertifiedBounds: null };
    }
}

async function saveWindowState(next: PullWindowState): Promise<void> {
    const value = JSON.stringify(next);
    await prisma.automationSetting.upsert({
        where: { key: WINDOW_STATE_KEY },
        update: { value },
        create: { key: WINDOW_STATE_KEY, value },
    });
}

/**
 * PARK — or release — the freshness stamp a run owed (round-36 gate, finding 4).
 *
 * Merged onto the RAW stored value, not onto `readWindowState()`'s normalised
 * one: that reader answers a corrupt or unreadable row with an all-null default,
 * and writing that back would erase a high-water mark over a transient read
 * error. A parse failure here throws into the catch and changes nothing, which
 * is the only safe direction for a repair write.
 *
 * Never throws: the run's own answer is already decided by the time this is
 * called, and failing to record the obligation must not turn a 503 into a crash.
 */
async function mergeWindowState(fields: Record<string, unknown>): Promise<void> {
    try {
        const row = await prisma.automationSetting.findUnique({ where: { key: WINDOW_STATE_KEY } });
        const parsed = row?.value ? JSON.parse(row.value) as Record<string, unknown> : {};
        // Unchanged is the common case, and a KV write nobody needs is a write
        // that can fail for nothing.
        if (Object.entries(fields).every(([key, value]) => parsed[key] === value)) return;
        const value = JSON.stringify({ ...parsed, ...fields });
        await prisma.automationSetting.upsert({
            where: { key: WINDOW_STATE_KEY },
            update: { value },
            create: { key: WINDOW_STATE_KEY, value },
        });
    } catch (error) {
        console.error("[cron/bank-register-pull] window-state merge failed", error instanceof Error ? error.message : "UnknownError");
    }
}

/**
 * STAMP THE CLOCK AND RELEASE THE OBLIGATION IN ONE TRANSACTION (Codex PR #443
 * gate round 37, finding 2).
 *
 * `stampPending` used to be cleared by any run that did not owe a stamp, which
 * read reasonably and was wrong: a continuation that failed for an unrelated
 * reason — a QuickBooks timeout, an ingest conflict — is not evidence that the
 * stamp landed, and clearing it there DELETED the only marker that would have
 * brought a later slot back. The obligation survives everything except the one
 * write that discharges it, so the release happens here, in the same
 * transaction as the marker itself, and nowhere else.
 *
 * A window state that will not parse does NOT roll the stamp back. The clock is
 * what matters and it is now correct; the flag is only a reminder to come back
 * for a write that has just succeeded. Losing the reminder costs a continuation
 * that finds nothing to do; losing the stamp costs the day's cards.
 */
/**
 * Merge this run's quarantines into the durable record and report what is still
 * outstanding.
 *
 * FAILS CLOSED (Codex PR #443 gate round 48, finding 2). This used to catch
 * every read and write failure and return only the CURRENT fetch's quarantines
 * — so a durable read that failed while this window happened to find none
 * returned `[]`, the stamp was warranted, and the chaser was released over a
 * ledger with rows missing that nobody could see. A quarantine store that
 * cannot be read is not an empty one.
 *
 * Every failure path therefore returns a BLOCKER. On a write failure the known
 * entries are preserved and reported, because forgetting them is the same lie
 * from the other direction.
 *
 * MERGED, not replaced: a transaction quarantined last night is still missing
 * tonight even if this window did not reach it. `firstSeenAt` keeps the age
 * visible, `lastSeenAt` says whether it is still being hit, and `version` is
 * what an acceptance is bound to — accepting "A as it was" must not silently
 * accept A after its reason or count changed.
 */
interface QuarantineOutcome {
    ok: boolean;
    reason: string | null;
    outstanding: Array<{ qbTxnId: string }>;
}

async function persistQuarantine(found: readonly QuarantinedTxn[]): Promise<QuarantineOutcome> {
    const blocker = (reason: string, entries: Array<{ qbTxnId: string }>): QuarantineOutcome =>
        ({ ok: false, reason, outstanding: entries });

    let existingRow;
    let acceptedRow;
    try {
        [existingRow, acceptedRow] = await Promise.all([
            prisma.automationSetting.findUnique({ where: { key: BANK_PULL_QUARANTINE_KEY } }),
            prisma.automationSetting.findUnique({ where: { key: BANK_PULL_QUARANTINE_ACCEPTED_KEY } }),
        ]);
    } catch (error) {
        console.error("[cron/bank-register-pull] quarantine read failed", error instanceof Error ? error.message : "UnknownError");
        return blocker(QUARANTINE_UNREADABLE_REASON, found.map((entry: QuarantinedTxn) => ({ ...entry })));
    }

    // A row that EXISTS but does not parse is not "nothing quarantined" — it is
    // a store this run cannot reason about, and overwriting it would destroy
    // the record of what was held.
    if (existingRow?.value && parseQuarantine(existingRow.value) === null) {
        console.error("[cron/bank-register-pull] quarantine state is malformed; refusing to overwrite it");
        return blocker(QUARANTINE_UNREADABLE_REASON, found.map((entry: QuarantinedTxn) => ({ ...entry })));
    }
    if (acceptedRow?.value && parseAcceptedQuarantine(acceptedRow.value) === null) {
        console.error("[cron/bank-register-pull] quarantine acceptances are malformed; refusing to read them as none");
        return blocker(QUARANTINE_UNREADABLE_REASON, found.map((entry: QuarantinedTxn) => ({ ...entry })));
    }

    const existing = parseQuarantine(existingRow?.value) ?? [];
    const accepted = parseAcceptedQuarantine(acceptedRow?.value) ?? [];
    const now = new Date().toISOString();
    const byId = new Map(existing.map(entry => [entry.qbTxnId, entry]));

    for (const entry of found) {
        const prior = byId.get(entry.qbTxnId);
        // THE REAL TYPED ENTRY, not a hard-coded reason and a zero. `version`
        // moves whenever the condition does, which is what an acceptance is
        // bound to: accepting a 2-split cardinality change must not silently
        // accept the same id after it becomes a 40-split runaway.
        const conditionChanged = !prior || prior.reason !== entry.reason || prior.count !== entry.count;
        byId.set(entry.qbTxnId, {
            qbTxnId: entry.qbTxnId,
            reason: entry.reason,
            count: entry.count,
            firstSeenAt: prior?.firstSeenAt ?? now,
            lastSeenAt: now,
            version: conditionChanged ? (prior?.version ?? 0) + 1 : (prior?.version ?? 1),
        });
    }

    const merged = [...byId.values()];
    try {
        const value = JSON.stringify(merged);
        await prisma.automationSetting.upsert({
            where: { key: BANK_PULL_QUARANTINE_KEY },
            update: { value },
            create: { key: BANK_PULL_QUARANTINE_KEY, value },
        });
    } catch (error) {
        console.error("[cron/bank-register-pull] quarantine write failed", error instanceof Error ? error.message : "UnknownError");
        // The KNOWN entries, not just this fetch's: the store may now disagree
        // with what we believe, and the safe belief is the larger one.
        return blocker(QUARANTINE_UNWRITABLE_REASON, merged);
    }

    return { ok: true, reason: null, outstanding: outstandingQuarantine(merged, accepted) };
}

/**
 * What the durable restatement record says, read BEFORE the pull.
 *
 * Before, because the mint's exclusion set is built from it: an unreadable
 * record means the mint dependency is not supplied at all (see runPull), which
 * is the same "the dependency is simply absent" idiom the feature flag already
 * uses — there is no "enabled" branch inside the pull to get wrong.
 */
interface ConflictOutcome {
    ok: boolean;
    reason: string | null;
    entries: BankPullConflictEntry[];
}

async function readConflictStore(): Promise<ConflictOutcome> {
    let row;
    try {
        row = await prisma.automationSetting.findUnique({ where: { key: BANK_PULL_CONFLICT_KEY } });
    } catch (error) {
        console.error("[cron/bank-register-pull] conflict read failed", error instanceof Error ? error.message : "UnknownError");
        return { ok: false, reason: CONFLICT_UNREADABLE_REASON, entries: [] };
    }
    // A row that EXISTS but does not parse is not "nothing restated" — it is a
    // store this run cannot reason about, and the one thing it decides is which
    // observations may never be minted.
    const parsed = parseBankPullConflicts(row?.value);
    if (parsed === null) {
        console.error("[cron/bank-register-pull] restatement record is malformed; refusing to read it as none");
        return { ok: false, reason: CONFLICT_UNREADABLE_REASON, entries: [] };
    }
    return { ok: true, reason: null, entries: parsed };
}

/**
 * Merge this run's restatements into the durable record.
 *
 * MERGED, not replaced, and with one deletion rule: an entry is dropped only on
 * POSITIVE VERIFICATION — its id was in a batch the ingest COMMITTED (`200 &&
 * ok`) and that response did not report it as a conflict, i.e. QuickBooks and
 * the stored row agree again. That is how a human reverting an edit in
 * QuickBooks clears the record with no code and no SQL.
 *
 * It used to be enough to have OFFERED the id. That is a much weaker claim: a
 * batch that answered 500, 400, or the bare post-insert-race 409 re-read
 * nothing, and every id in it was nonetheless recorded as agreed and its prior
 * conflict deleted. A deleted conflict is one the mint stops excluding, and
 * minting a stale observation is permanent — `BankLine.amountCents` is
 * immutable by trigger. A record is never forgotten without evidence.
 *
 * Entries outside `verified` are carried forward untouched: a narrow window
 * must not forget what a wider one found.
 */
export function mergeConflictRecord(
    found: readonly QboRestatementConflict[],
    verified: readonly string[],
    prior: readonly BankPullConflictEntry[],
    now: string,
): BankPullConflictEntry[] {
    const byId = new Map(prior.map(entry => [entry.qbTxnId, entry]));
    const foundIds = new Set(found.map(conflict => conflict.qbTxnId));

    // RE-READ AND NOT REPORTED BACK = QuickBooks agrees with us again. That is
    // the whole resolution path: a human changes the transaction back, the next
    // run re-reads it, and the record clears itself.
    for (const id of verified) {
        if (foundIds.has(id)) continue;
        byId.delete(id);
    }
    for (const conflict of found) {
        const existing = byId.get(conflict.qbTxnId);
        byId.set(conflict.qbTxnId, {
            qbTxnId: conflict.qbTxnId,
            fields: [...conflict.fields],
            linked: conflict.linked,
            // The AGE survives; only the reading of the condition is replaced.
            firstSeenAt: existing?.firstSeenAt || now,
            lastSeenAt: now,
        });
    }
    return [...byId.values()];
}

async function persistConflicts(
    found: readonly QboRestatementConflict[],
    verified: readonly string[],
    prior: readonly BankPullConflictEntry[],
): Promise<ConflictOutcome> {
    const merged = mergeConflictRecord(found, verified, prior, new Date().toISOString());
    try {
        const value = JSON.stringify(merged);
        await prisma.automationSetting.upsert({
            where: { key: BANK_PULL_CONFLICT_KEY },
            update: { value },
            create: { key: BANK_PULL_CONFLICT_KEY, value },
        });
    } catch (error) {
        console.error("[cron/bank-register-pull] conflict write failed", error instanceof Error ? error.message : "UnknownError");
        // The KNOWN entries, not just this run's: the store may now disagree
        // with what we believe, and the safe belief is the larger one.
        return { ok: false, reason: CONFLICT_UNWRITABLE_REASON, entries: merged };
    }

    return { ok: true, reason: null, entries: merged };
}

async function commitFreshnessStamp(at: string): Promise<void> {
    await prisma.$transaction(async tx => {
        await tx.automationSetting.upsert({
            where: { key: BANK_PULL_LAST_SUCCESS_KEY },
            update: { value: at },
            create: { key: BANK_PULL_LAST_SUCCESS_KEY, value: at },
        });
        const row = await tx.automationSetting.findUnique({ where: { key: WINDOW_STATE_KEY } });
        if (!row?.value) return;
        let parsed: Record<string, unknown>;
        try {
            parsed = JSON.parse(row.value) as Record<string, unknown>;
        } catch {
            console.error("[cron/bank-register-pull] window state unparseable; stamp committed, obligation left parked");
            return;
        }
        if (parsed.stampPending !== true) return;
        delete parsed.stampPending;
        await tx.automationSetting.update({
            where: { key: WINDOW_STATE_KEY },
            data: { value: JSON.stringify(parsed) },
        });
    });
}

/**
 * Is there parked work a continuation pass should pick up?
 *
 * `continueAfter` is the intra-window resume point a budget-truncated ingest
 * writes; `mintRemainingCursor` is where a truncated mint stopped;
 * `retryPending` is a window that ingested cleanly but could not be CERTIFIED —
 * today, one whose clearance probe failed. Any one of them means the last run
 * left the register in a state it already reported as incomplete, so a
 * continuation has real work. All null means the last run finished, and a resume
 * pass must cost nothing.
 *
 * The third was the gap (Codex PR #443 gate round 34, finding 2): a failed probe
 * is not a TRUNCATION, so it wrote neither of the first two — the window was
 * cleared as finished and every 15-minute resume slot answered
 * `nothing-in-progress` while the register stayed uncertified until the next
 * night, long after the 10:00 chaser had given up on it.
 *
 * THE FOURTH AND FIFTH ARE THE SAME SHAPE AGAIN (round-36 gate, finding 1).
 *
 * A reconcile that stopped on its own cap leaves `reconcileRemaining`, and a
 * window the PLANNER capped leaves nothing at all — its ingest finished, so
 * `continueAfter` is cleared and the mark legitimately advances. Both report
 * `complete: false` and both used to answer "nothing in progress", so a
 * backlog wide enough to need several windows drained one NIGHT per window
 * while the chaser waited on a stamp that could not come.
 *
 * `continuationPending` is the general form of the question the specific
 * markers each answer a piece of: not "where do I pick up" but "is the picture
 * finished". It is the run's own `complete` verdict, written on every save so
 * it cannot outlive the state it describes — and NOT set for a failed clearance
 * probe, whose retries are deliberately bounded (see PROBE_RETRY_LIMIT).
 *
 * The sixth is `stampPending`: a run that succeeded at everything except
 * recording it (round-36 gate, finding 4).
 */
export function pullContinuationPending(state: PullWindowState): boolean {
    return (state.continueAfter ?? null) !== null
        || (state.mintRemainingCursor ?? null) !== null
        || (state.retryPending ?? null) !== null
        || (state.reconcileRemaining ?? 0) > 0
        || state.continuationPending === true
        || state.stampPending === true;
}

async function handleGET(request: Request) {
    if (!isCronAuthorized(request)) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    /**
     * THE CONTINUATION PASS (Codex PR #443 gate round 33, finding 4).
     *
     * The pull is resumable — a run that hits its wall clock parks
     * `continueAfter` and reports `complete: false` — but it was invoked exactly
     * once a night, at 02:00. So a truncated pull sat parked for eleven hours
     * and the 10:00 chaser found a register that had never been certified
     * current, held its cycle open, and the 14:30 cards did not go out. The
     * backlog needed another invocation and nothing was scheduled to give it
     * one.
     *
     * Checked BEFORE the lease, exactly as the chaser's own `?continue=1` does:
     * a resume pass with nothing to do must not even briefly contend with the
     * nightly run for the lease.
     */
    if (new URL(request.url).searchParams.get("continue") === "1") {
        const parked = await readWindowState();
        if (!pullContinuationPending(parked)) {
            return NextResponse.json({ ok: true, skipped: "nothing-in-progress" });
        }
    }

    // A DURABLE lease, held for the WHOLE pull including the token refresh.
    // The advisory claim it replaces committed — and so released — before the
    // first QBO call, so two invocations could both fetch, both ingest and both
    // mint against the same gap.
    const now = new Date();
    const token = randomUUID();
    if (!(await takeLease(CLAIM_LOCK_KEY, RUN_LEASE_MS, now, token))) {
        return NextResponse.json({ ok: true, skipped: "already-running" });
    }
    try {
        return await runPull();
    } catch (error) {
        /**
         * AN UNREADABLE SPLIT MANIFEST STOPS THE RUN (round-48 gate, finding 1).
         *
         * It is thrown before any ingest and before any state save, so nothing
         * this invocation touched was written: no observations, no manifest
         * overwrite, no high-water advance. What is left to do is make the
         * failure VISIBLE and make sure somebody comes back for it — a silent
         * `{}` was what let a cardinality change mint a duplicate line and then
         * bury the evidence.
         */
        if (error instanceof SplitManifestUnreadableError) {
            console.error("[cron/bank-register-pull] split manifest unreadable", error.message);
            await mergeWindowState({
                continuationPending: true,
                continuationReason: MANIFEST_UNREADABLE_REASON,
            });
            await recordBlockedReason(MANIFEST_UNREADABLE_REASON);
            return NextResponse.json(
                { ok: false, error: MANIFEST_UNREADABLE_REASON, detail: error.message },
                { status: 503 },
            );
        }
        throw error;
    } finally {
        await releaseLease(CLAIM_LOCK_KEY, token);
    }
}

// runPull() and the skip branches above already set status from their own
// ok/error state (see runPull's own `NextResponse.json(summary, { status })`
// at its end) — the wrapper's default status-based rule classifies this
// correctly with no predicate.
export const GET = withCronHeartbeat("BANK_REGISTER_PULL", handleGET);

/**
 * How far back a mint pass looks for still-unlinked QBO observations: THE SAME
 * 60-calendar-day boundary as the deep sweep and the missing-receipt chaser.
 *
 * It was 45, and shorter is the dangerous direction: the chaser opens a chase
 * for a 50-day-old charge, minting cannot see the observation that would give
 * it a canonical line, and that chase can never close by itself.
 */
const MINT_LOOKBACK_DAYS = REGISTER_WINDOW_DAYS;

/** Rows per mint transaction. Small enough to commit well inside the timeout. */
const MINT_BATCH_SIZE = 200;
/** Explicit, because Prisma's interactive-transaction default is 5s. */
const MINT_TX_TIMEOUT_MS = 20_000;
/** Bounds one invocation; the nightly cron picks up whatever is left. */
const MINT_MAX_BATCHES = 10;

/**
 * Mint canonical BankLines from QBO observations that reconcile could not link
 * (Justin, decision 3). Gated by `BANK_LINE_MINT_FROM_QBO` at the call site.
 *
 * The planning is pure (`planQboMint`); this is the I/O around it. Each mint is
 * ONE transaction that creates the line and links the observation to it, so a
 * crash can never leave a canonical line nobody points at, or an observation
 * pointing at a line that was rolled back. The link is guarded on
 * `bankLineId: null`, so a concurrent reconcile that just claimed the same
 * observation wins and this mint rolls back rather than forking the identity.
 */
async function mintFromQbo(
    account: string,
    deadlineAt?: number,
    exclude?: ReadonlySet<string>,
): Promise<{ minted: number; skipped: Record<string, number>; complete: boolean; remainingCursor: string | null; possibleTwinObservationIds: string[] }> {
    // THE MINT FLOOR. Unset is no floor. Any other value that is not a real
    // date (blank included) skips THE MINT, loudly and on the record, rather
    // than reading as "no floor", which would let the first enabled run mint
    // straight back into statement history. It does not fail the pull: the
    // register, reconcile and the freshness stamp have nothing to do with it.
    const floorSetting = parseMintFloor(process.env[BANK_LINE_MINT_FLOOR_ENV]);
    if (!floorSetting.ok) {
        console.error(`[cron/bank-register-pull] ${BANK_LINE_MINT_FLOOR_ENV} is set but is not a valid YYYY-MM-DD date; mint skipped`);
        return { minted: 0, skipped: { invalidMintFloor: 1 }, complete: true, remainingCursor: null, possibleTwinObservationIds: [] };
    }
    // The observations held as possible twins, gathered across batches for the
    // logged summary.
    const possibleTwinObservationIds = new Set<string>();
    const result = await mintBatches(account, floorSetting.floor, possibleTwinObservationIds, deadlineAt, exclude);
    return { ...result, possibleTwinObservationIds: [...possibleTwinObservationIds] };
}

async function mintBatches(
    account: string,
    floor: string | null,
    possibleTwinObservationIds: Set<string>,
    deadlineAt?: number,
    exclude?: ReadonlySet<string>,
): Promise<{ minted: number; skipped: Record<string, number>; complete: boolean; remainingCursor: string | null }> {
    // The START of the oldest allowed day, not an instant 60 days ago:
    // `postedDate` is a `@db.Date` at UTC midnight, so an instant boundary
    // silently drops the whole of its own oldest day and moves every run.
    const since = registerWindowStart(new Date(), MINT_LOOKBACK_DAYS);
    // The possible-twin hold looks POSSIBLE_TWIN_DAYS either side of an
    // observation, so the statement lines it compares against start that much
    // before the window; only FREE ones are read from that margin (their own
    // observations are outside the window, so a claimed one would look free).
    const holdSince = new Date(since.getTime() - POSSIBLE_TWIN_DAYS * 86_400_000);
    let minted = 0;
    let remainingCursor: string | null = null;
    const skipped: Record<string, number> = {};

    // BOUNDED BATCHES, each its own transaction. One transaction for the whole
    // run held the identity lock for as long as the mint took and kept an
    // interactive transaction open across hundreds of writes — on a pgbouncer
    // pool that is exactly the shape that hits Prisma's default 5s timeout and
    // rolls the entire night back. Now each batch takes the lock, plans inside
    // it, writes at most MINT_BATCH_SIZE rows, and commits; the next batch
    // re-reads the world, so nothing is planned against stale state.
    for (let batch = 0; batch < MINT_MAX_BATCHES; batch++) {
        // THE RUN'S ABSOLUTE DEADLINE, CHECKED PER BATCH. Minting creates
        // permanent rows; being killed by the platform half way through leaves
        // the pull with no checkpoint written, so it re-fetches the same window
        // and mints against a picture it has already half-acted on. The
        // deadline handed in already holds back CHECKPOINT_RESERVE_MS.
        if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
            skipped["deadline"] = (skipped["deadline"] ?? 0) + 1;
            // TRUNCATED, and it says so. See the return below.
            return { minted, skipped, complete: false, remainingCursor: "deadline" };
        }
        const result = await prisma.$transaction(async tx => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${BANK_LINE_IDENTITY_LOCK}))`;
            // AND THE LEDGER EPOCH, BEFORE ANY BankLine WRITE (round-37 gate,
            // finding 3). The chaser fences its completion stamp on this
            // counter; bumping it first is what makes that fence real —
            // this transaction holds the row until it commits, so a chaser
            // validating at the same moment waits and then sees movement
            // instead of certifying a list these rows are missing from.
            await bumpBankLedgerEpoch(tx);

            const [observations, existingLines] = await Promise.all([
                tx.bankLineObservation.findMany({
                    where: {
                        source: "QBO_REGISTER",
                        account,
                        postedDate: { gte: since },
                        // NEVER MINT A CONFLICTED OBSERVATION. It holds content
                        // QuickBooks has since changed; minting copies that
                        // content into a canonical line whose `amountCents` is
                        // immutable by trigger, so a stale mint is permanent and
                        // only a human with SQL can unpick it. `sourceLineId` is
                        // the qbTxnId for a QBO_REGISTER row.
                        ...(exclude && exclude.size > 0 ? { sourceLineId: { notIn: [...exclude] } } : {}),
                    },
                    select: { id: true, account: true, postedDate: true, amountCents: true, rawDescriptor: true, checkNumber: true, clearedStatus: true, bankLineId: true, sourceLineId: true },
                }),
                tx.bankLine.findMany({
                    where: {
                        account,
                        OR: [
                            { postedDate: { gte: since } },
                            { postedDate: { gte: holdSince, lt: since }, sourceOfRecord: "STATEMENT", observations: { none: { source: "QBO_REGISTER" } } },
                        ],
                    },
                    select: { id: true, account: true, postedDate: true, amountCents: true, rawDescriptor: true, checkNumber: true, sourceOfRecord: true, qbTxnId: true },
                }),
            ]);

            const plan = planQboMint(
                observations.map(row => ({
                    id: row.id,
                    account: row.account,
                    postedDate: row.postedDate.toISOString().slice(0, 10),
                    amountCents: row.amountCents,
                    rawDescriptor: row.rawDescriptor,
                    normalizedPayee: bankLineIdentityPayee({ memo: row.rawDescriptor }),
                    checkNumber: row.checkNumber,
                    clearedStatus: row.clearedStatus,
                    bankLineId: row.bankLineId,
                    qbTxnId: row.sourceLineId,
                })),
                existingLines.map(row => ({
                    id: row.id,
                    qbTxnId: row.qbTxnId,
                    account: row.account,
                    postedDate: row.postedDate.toISOString().slice(0, 10),
                    amountCents: row.amountCents,
                    normalizedPayee: bankLineIdentityPayee({ memo: row.rawDescriptor }),
                    checkNumber: row.checkNumber,
                    sourceOfRecord: row.sourceOfRecord,
                    rawDescriptor: row.rawDescriptor,
                })),
                new Date(),
                { floor },
            );

            const slice = plan.mint.slice(0, MINT_BATCH_SIZE);
            let mintedHere = 0;
            for (const observation of slice) {
                const line = await tx.bankLine.create({
                    data: {
                        account: observation.account,
                        postedDate: new Date(`${observation.postedDate}T00:00:00Z`),
                        amountCents: observation.amountCents,
                        rawDescriptor: observation.rawDescriptor,
                        normalizedPayee: observation.normalizedPayee,
                        checkNumber: observation.checkNumber,
                        state: "POSTED",
                        sourceOfRecord: "QBO",
                    },
                });
                // Guarded even under the lock: reconcile does not take this lock
                // (it only links, never mints), so it can still claim the
                // observation. Losing that race must roll the new line back with
                // it rather than leave an orphan.
                const linked = await tx.bankLineObservation.updateMany({
                    where: { id: observation.id, bankLineId: null },
                    data: { bankLineId: line.id },
                });
                if (linked.count === 0) throw new ObservationClaimedError();
                mintedHere++;
            }
            return {
                mintedHere,
                skipped: plan.skipped,
                held: plan.possibleTwins.map(hold => hold.observationId),
                more: plan.mint.length > slice.length,
                // The oldest observation still waiting, so a truncated run can
                // say WHERE it stopped rather than merely that it did.
                nextId: plan.mint[slice.length]?.id ?? null,
            };
        }, { timeout: MINT_TX_TIMEOUT_MS });

        minted += result.mintedHere;
        for (const [key, value] of Object.entries(result.skipped)) skipped[key] = value;
        for (const id of result.held) possibleTwinObservationIds.add(id);
        if (!result.more) return { minted, skipped, complete: true, remainingCursor: null };
        remainingCursor = result.nextId;
    }

    /**
     * THE BATCH CAP BIT, and it is not a detail.
     *
     * Falling out of this loop means there is more to mint and this invocation
     * chose to stop. Reporting that as a finished mint let the caller stamp the
     * freshness clock, which tells the health check the register is current
     * while a backlog of unminted observations sits behind it — and every
     * following run re-derives the same first ten batches, so the backlog never
     * drains and nothing ever says so.
     */
    return { minted, skipped, complete: false, remainingCursor };
}

class ObservationClaimedError extends Error {}

/** Write the health probe's blocked reason directly, outside a full run. */
async function recordBlockedReason(reason: string): Promise<void> {
    try {
        await prisma.automationSetting.upsert({
            where: { key: BANK_PULL_BLOCKED_REASON_KEY },
            update: { value: reason },
            create: { key: BANK_PULL_BLOCKED_REASON_KEY, value: reason },
        });
    } catch (error) {
        console.error("[cron/bank-register-pull] blocked-reason write failed", error instanceof Error ? error.message : "UnknownError");
    }
}

async function runPull() {
    const startedAt = Date.now();
    const windowState = await readWindowState();
    // READ BEFORE THE PULL, because the mint's exclusion set is built from it.
    const conflictStore = await readConflictStore();
    const summary = await runBankRegisterPull({
        account: BANK_REGISTER_ACCOUNT,
        days: BANK_REGISTER_PULL_DAYS,
        windowState,
        saveWindowState,
        /**
         * THE MANIFEST FAILS CLOSED (Codex PR #443 gate round 48, finding 1).
         *
         * This used to swallow every read and parse failure and return `{}`,
         * which is not "no manifest" — it is "every transaction looks new".
         * `convertRegisterRows` can only detect a 1↔N cardinality change by
         * comparing against prior state, so a transient read failure emitted
         * fresh `T#0`/`T#1` observations while the old bare `T` observation and
         * its minted BankLine stayed behind, and the next successful write
         * replaced the manifest and hid the transition for ever.
         *
         * So an unreadable or malformed manifest THROWS, before any ingest and
         * before any state save. The route turns that into a 503 with a
         * continuation obligation, and the health probe reports
         * `bank-manifest-unreadable`. Losing a night is recoverable; minting a
         * duplicate canonical line silently is not.
         */
        loadSplitManifest: async () => {
            const row = await prisma.automationSetting.findUnique({
                where: { key: BANK_PULL_SPLIT_MANIFEST_KEY },
            });
            // An ABSENT row is a real answer: no pull has written one yet. An
            // unreadable one is not.
            if (!row) return {};
            if (!row.value) return {};
            let parsed;
            try {
                parsed = JSON.parse(row.value);
            } catch {
                throw new SplitManifestUnreadableError("the stored split manifest is not valid JSON");
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                throw new SplitManifestUnreadableError("the stored split manifest is not an object");
            }
            // SCHEMA-CHECKED, not merely parsed: a manifest whose shape is
            // wrong tells the converter nothing, and silently telling it
            // nothing is the failure this guard exists for.
            const out: Record<string, string[]> = {};
            for (const [qbTxnId, hashes] of Object.entries(parsed)) {
                if (!Array.isArray(hashes) || !hashes.every(hash => typeof hash === "string")) {
                    throw new SplitManifestUnreadableError(
                        `the stored split manifest entry for ${qbTxnId} is not a list of hashes`,
                    );
                }
                out[qbTxnId] = hashes as string[];
            }
            return out;
        },
        saveSplitManifest: async manifest => {
            const value = JSON.stringify(manifest);
            await prisma.automationSetting.upsert({
                where: { key: BANK_PULL_SPLIT_MANIFEST_KEY },
                update: { value },
                create: { key: BANK_PULL_SPLIT_MANIFEST_KEY, value },
            });
        },
        budgetMs: PULL_BUDGET_MS,
        elapsedMs: () => Date.now() - startedAt,

        fetchRows: async (startDate, endDate) => {
            // Tokens are fetched lazily INSIDE fetchBankRegister (only on a
            // cache miss), and the call rides qbFetch's timeout budget.
            const register = await fetchBankRegister(getFreshQBTokens, startDate, endDate);
            // `clearedProbeOk` travels WITH the rows. It used to be dropped
            // here, so a register fetched without any clearance answer was
            // indistinguishable from a fully-answered one and the run stamped
            // the freshness clock over it (Codex PR #443 gate round 33,
            // finding 1).
            return { rows: register.rows, stale: register.stale, clearedProbeOk: register.clearedProbeOk };
        },

        /**
         * ONE EDITED TRANSACTION MUST NOT STOP THE REGISTER.
         *
         * In `abort` mode the ingest 409s and rolls the whole batch back, so
         * `BANK_PULL_LAST_SUCCESS_KEY` never advances, `bank-pull-stale` fires
         * after 36h and the receipt chaser blocks — which is exactly what
         * QuickBooks txn 6696 did for eleven days. Quarantine excludes the
         * restated line and commits the rest; the stored row is still never
         * rewritten, and the excluded id never mints (see mintFromQbo below).
         */
        conflictMode: "quarantine",

        /**
         * THE RECORD IS WRITTEN BEFORE THE MINT, not after the run.
         *
         * It used to be persisted out here, once `runBankRegisterPull` had
         * already minted and saved the window checkpoint — so a crash or a
         * failed KV write in between lost the exclusion while the canonical
         * line it was meant to prevent had already been created, permanently
         * (`BankLine.amountCents` is immutable by trigger). Handed in as a
         * dependency, it runs after the last ingest batch and before the mint
         * gate, and an unwritable store stops the mint and the checkpoint
         * instead of being discovered too late to matter.
         *
         * ABSENT when the store could not be READ, which is the same "the
         * dependency is simply absent" idiom the mint below uses: overwriting a
         * record we could not parse would destroy the list of observations that
         * may never be minted.
         */
        ...(conflictStore.ok
            ? {
                persistConflicts: (found: readonly QboRestatementConflict[], verified: readonly string[]) =>
                    persistConflicts(found, verified, conflictStore.entries),
            }
            : {}),
        /**
         * AND THE UNREADABLE CASE TRAVELS IN, rather than being applied after
         * the run (round-49 gate).
         *
         * Omitting `persistConflicts` and `mintFromQbo` was not enough: the pull
         * still finished with `ok: true`, and the window-state save is gated on
         * exactly that, so the high-water mark advanced. The restatements the
         * run had just found were persisted nowhere, and `PULL_OVERLAP_DAYS` is
         * 3 while the mint looks back 60 — so once they aged out of the overlap
         * the register would never re-offer them and nothing excluded them from
         * the mint. The flag makes the pull refuse the mint AND the checkpoint
         * at the same point it already refuses them for an unwritable store.
         */
        conflictStoreUnreadable: !conflictStore.ok,

        ingest: async (account: string, lines: BankRegisterIngestLine[], options?: { onConflict?: "abort" | "quarantine" }) => {
            const response = await bankLedgerIngestHandlers.handleQboRegister(account, lines, options);
            let body: BankRegisterIngestResult["body"] = null;
            try { body = (await response.json()) as BankRegisterIngestResult["body"]; } catch { /* non-JSON error body */ }
            return { status: response.status, body };
        },

        reconcile: async (account: string, deadlineAt?: number, scope?: { since: string; window: { startDate: string; endDate: string } }) => {
            // The run's absolute deadline goes THROUGH to the linker's own
            // batch loop: links it cannot start come back in `remaining`
            // instead of the platform killing this run mid-chunk. The scope
            // goes through for the same reason — one implementation, told what
            // it may read and which part of it this run answers for.
            const result = await bankLedgerReconcileHandlers.runReconcile(account, deadlineAt, scope);
            return {
                linked: result.linked,
                proposed: result.proposed,
                // Surfaced, not swallowed: a rolled-back chunk and un-attempted
                // links both leave observations unlinked.
                chunkErrors: result.chunkErrors.length,
                remaining: result.remaining,
                // Surfaced, not discarded (Codex round-31 gate, finding 2): a
                // group reconcile could not resolve is a human call, not
                // something it can guess at. This used to be dropped here, so
                // those groups never showed up anywhere the pull reported.
                ambiguous: result.ambiguous,
                ambiguousStale: result.ambiguousStale,
                pairedByOrder: result.pairedByOrder,
                // Reported into the logged summary, never gating: see
                // reconcileCrossSource. `??` because a stubbed reconcile may
                // predate the tier.
                crossSourceProposed: result.crossSource?.length ?? 0,
                crossSourceLinked: result.crossSourceLinked ?? 0,
                crossSourceUnresolvedObservationIds: result.crossSourceUnresolvedObservationIds ?? [],
                crossSourceExcludedForConflict: result.crossSourceExcludedForConflict ?? 0,
                crossSourceSkipped: result.crossSourceSkipped ?? null,
            };
        },

        // Justin, decision 3: a QuickBooks POSTED register row is good enough to
        // mint a canonical line from — NOT "the bank feed is bank truth", which
        // this pull has no way to read (round-37 gate, finding 1). OFF by
        // default — the dependency is simply absent unless the flag is on, so
        // there is no "enabled" branch inside the pull to get wrong.
        //
        // AND ABSENT AGAIN WHEN THE CONFLICT STORE COULD NOT BE READ. Minting
        // is the one irreversible thing this cron does, and the prior-conflict
        // set is what keeps it off a stale observation; without it the
        // exclusion cannot be enforced, so there is nothing to mint safely.
        // The exclusion is the union of what is DURABLY known (including
        // conflicts from outside this run's window) and what this run found.
        ...(process.env.BANK_LINE_MINT_FROM_QBO === "true" && conflictStore.ok
            ? {
                mintFromQbo: (account: string, deadlineAt?: number, runConflicts: readonly string[] = []) =>
                    mintFromQbo(account, deadlineAt, new Set([
                        ...conflictStore.entries.map(entry => entry.qbTxnId),
                        ...runConflicts,
                    ])),
            }
            : {}),
    });

    // HOW MANY OBSERVATIONS QUICKBOOKS HAS NOT CLEARED.
    //
    // Counted directly, not read off the mint pass, because the mint pass only
    // runs when BANK_LINE_MINT_FROM_QBO is on and this number is true either
    // way. These rows are the honest residue of the clearance gate: real
    // QuickBooks postings that stay observations — visible on the Bank page,
    // absent from the canonical ledger, and therefore never chased — until
    // QuickBooks says they cleared. A read failure leaves the previous count
    // alone rather than writing a reassuring zero.
    try {
        const uncleared = await prisma.bankLineObservation.count({
            where: {
                source: "QBO_REGISTER",
                account: BANK_REGISTER_ACCOUNT,
                postedDate: { gte: registerWindowStart(new Date(), MINT_LOOKBACK_DAYS) },
                bankLineId: null,
                OR: [
                    { clearedStatus: null },
                    { clearedStatus: { notIn: ["Reconciled", "Cleared"] } },
                ],
            },
        });
        await prisma.automationSetting.upsert({
            where: { key: BANK_PULL_UNCLEARED_KEY },
            update: { value: String(uncleared) },
            create: { key: BANK_PULL_UNCLEARED_KEY, value: String(uncleared) },
        });
    } catch (error) {
        console.error("[cron/bank-register-pull] uncleared-count write failed", error instanceof Error ? error.message : "UnknownError");
    }

    // Same-identity groups reconcile refused to guess a pairing for — a human
    // call, never auto-resolved. `summary.reconciled` is only absent when
    // reconcile itself never completed (it threw, see runBankRegisterPull),
    // in which case there is nothing new to report and the LAST recorded
    // count must stand rather than reading as "resolved".
    const ambiguousCount = summary.reconciled?.ambiguous?.length ?? 0;
    const staleAmbiguous = summary.reconciled?.ambiguousStale ?? [];
    const pairedByOrder = summary.reconciled?.pairedByOrder ?? [];
    if (ambiguousCount > 0) {
        console.warn("[cron/bank-register-pull] ambiguous reconcile groups need a human", ambiguousCount);
    }
    if (pairedByOrder.length > 0) {
        // An INFERENCE, logged as one. Equal-cardinality groups are paired by
        // sorted order rather than left to block the world (see
        // reconcileObservations); that decision has to be findable afterwards.
        console.log("[cron/bank-register-pull] groups paired by order", JSON.stringify(pairedByOrder.map(ambiguousGroupKey)));
    }
    if (summary.reconciled) {
        try {
            await prisma.automationSetting.upsert({
                where: { key: BANK_PULL_AMBIGUOUS_KEY },
                update: { value: String(ambiguousCount) },
                create: { key: BANK_PULL_AMBIGUOUS_KEY, value: String(ambiguousCount) },
            });
        } catch (error) {
            console.error("[cron/bank-register-pull] ambiguous-count write failed", error instanceof Error ? error.message : "UnknownError");
        }
        // RESIDUAL AMBIGUITY FROM BEFORE THIS WINDOW is recorded separately and
        // never gates the stamp (Codex round-33 gate, finding 2). It is real and
        // somebody has to resolve it, but a duplicate pair from two months ago
        // is not evidence that TONIGHT'S register is unsettled — and treating it
        // as such switched every owner's chase cards off indefinitely. The keys
        // ride along so the health reason says WHICH groups, not just how many.
        try {
            const value = JSON.stringify({ count: staleAmbiguous.length, keys: staleAmbiguous.map(ambiguousGroupKey) });
            await prisma.automationSetting.upsert({
                where: { key: BANK_PULL_AMBIGUOUS_STALE_KEY },
                update: { value },
                create: { key: BANK_PULL_AMBIGUOUS_STALE_KEY, value },
            });
        } catch (error) {
            console.error("[cron/bank-register-pull] stale-ambiguous write failed", error instanceof Error ? error.message : "UnknownError");
        }
    }

    // WHY THE STAMP IS BEING WITHHELD, when it is and the cause is not a
    // failure. `bank-pull-stale` eventually fires on its own, 36 hours later —
    // this says which of the silent causes it was, immediately, the same way
    // `chaser-blocked:<reason>` does for the sweep. Written on EVERY run so a
    // recovered probe clears the alarm rather than leaving it latched.
    try {
        // EXHAUSTION IS ITS OWN REASON. `cleared-probe-failed` says a retry is
        // scheduled; `probe-retries-exhausted` says the retries are over and
        // nobody is coming back for this window — a human has to look at the
        // QuickBooks report endpoint. Reading them as the same string would hide
        // the moment the system stopped trying.
        const value = summary.clearedProbeOk === false
            ? (summary.reason === "probe-retries-exhausted" ? "probe-retries-exhausted" : "cleared-probe-failed")
            : "";
        await prisma.automationSetting.upsert({
            where: { key: BANK_PULL_BLOCKED_REASON_KEY },
            update: { value },
            create: { key: BANK_PULL_BLOCKED_REASON_KEY, value },
        });
    } catch (error) {
        console.error("[cron/bank-register-pull] blocked-reason write failed", error instanceof Error ? error.message : "UnknownError");
    }

    // WHICH DAYS ARE STILL UNCERTIFIED, if any (round-35 gate, finding 1).
    // Written on EVERY run, empty when the span is clear, so the health reason
    // appears the night the probe fails and disappears the run it is re-read —
    // never latched, and never inferred from a stamp that simply stopped moving.
    try {
        const value = uncertifiedWindowValue(summary.uncertified ?? null);
        await prisma.automationSetting.upsert({
            where: { key: BANK_PULL_UNCERTIFIED_KEY },
            update: { value },
            create: { key: BANK_PULL_UNCERTIFIED_KEY, value },
        });
    } catch (error) {
        console.error("[cron/bank-register-pull] uncertified-window write failed", error instanceof Error ? error.message : "UnknownError");
    }

    if (!summary.ok) {
        console.error("[cron/bank-register-pull]", JSON.stringify(summary));
    } else if (summary.inserted > 0 || summary.observations > 0) {
        console.log("[cron/bank-register-pull]", JSON.stringify(summary));
    }
    // ANY failure is a 500, not just a conflict. A QuickBooks restatement, a
    // failed ingest batch, a failed reconcile or a failed mint all leave the
    // matcher working from incomplete truth — and a 200 meant the platform
    // never surfaced it, so nobody looked. Whatever committed stays committed
    // and re-running is a no-op for it.
    // Record the last COMPLETE SUCCESS, not the last run: pipeline-health reads
    // this to decide whether the chaser is being fed, and a failed run that
    // stamped the clock would keep the health check green while the pull was
    // dead. A budget-truncated run is not a failure, but it is not proof the
    // register is current either — it read part of one window — so it does not
    // stamp the clock. If truncation persists, the mark goes stale and
    // `bank-pull-stale` fires, which is exactly the signal wanted.
    // UNRESOLVED AMBIGUITY is the same shape of lie: reconcile left a
    // same-identity group unmatched on purpose, and stamping the clock over it
    // told the health check the register was fully current while a manual
    // decision sat waiting. `bank-pull-ambiguous` is what surfaces that
    // instead (see evaluatePipelineHealth) — and only for ambiguity inside THIS
    // run's window, because older residue is a backlog somebody owes an answer
    // on, not a reason to hold back today's cards (round-33 gate, finding 2).
    // A FAILED CLEARANCE PROBE is the third shape of the same lie, and the one
    // this line used to be blind to: the register came back, the rows ingested,
    // and nothing clearance-gated could run over any of them — every row reads
    // "Unknown", so minting can do nothing and the uncleared count means
    // nothing. `clearedProbeOk` is already folded into `complete`; it is named
    // here too because THIS is the line the invariant is about, and a future
    // change to `complete` must not quietly reopen it (round-33 gate, finding 1).
    // AND NO OUTSTANDING UNCERTIFIED DAYS. `complete` and `clearedProbeOk` are
    // both statements about THIS run's window; neither one can see the week
    // behind it whose clearance probe failed and whose retries were exhausted.
    // That was the fourth shape of the lie: a narrow, healthy, complete overlap
    // window stamped the clock over observations that had never been certified
    // and were never offered to the mint (round-35 gate, finding 1).
    /**
     * A QUARANTINE IS MISSING ROWS, AND MISSING ROWS BLOCK THE STAMP (round-46
     * gate, finding 2).
     *
     * Round 45 excluded the transaction and left `ok`/`complete` true, so the
     * state advanced, the freshness clock stamped, and the chaser released
     * cards over a register that was short by exactly those rows. The
     * quarantine was only a log line.
     *
     * It is persisted here and it holds the stamp — the same treatment as
     * ambiguity, and for the same reason — until a person accepts it. Accepting
     * does not un-miss the rows; it records that somebody looked and decided
     * the pipeline should move anyway, which is a judgement no rule can make.
     */
    const quarantine = await persistQuarantine(summary.quarantined ?? []);
    /**
     * A quarantine store this run could not READ or WRITE blocks the stamp just
     * as a real quarantine does (round-48 gate, finding 2). "We do not know
     * what is held" and "nothing is held" were the same answer before, and the
     * first one certified a ledger with rows missing.
     */
    if (!quarantine.ok && quarantine.reason) {
        summary.quarantineStateReason = quarantine.reason;
        await recordBlockedReason(quarantine.reason);
    }
    const quarantineHeld = quarantine.ok ? quarantine.outstanding : quarantine.outstanding;
    const quarantineBlocked = !quarantine.ok;
    /**
     * WHAT THE DURABLE RECORD DID, read as one answer from two places.
     *
     * The MERGE itself now happens inside `runBankRegisterPull`, through the
     * `persistConflicts` dependency above — before the mint and before the
     * window checkpoint, because those are the irreversible steps it exists to
     * gate. What is left here is reading the outcome: the store was either
     * unreadable before the run (the dependency was never supplied, so nothing
     * was overwritten) or unwritable during it (the pull already refused to
     * mint or advance).
     */
    const conflictOutcome: { ok: boolean; reason: string | null } = !conflictStore.ok
        ? { ok: false, reason: CONFLICT_UNREADABLE_REASON }
        : summary.conflictStore === "unwritable"
            ? { ok: false, reason: CONFLICT_UNWRITABLE_REASON }
            : { ok: true, reason: null };
    /**
     * AND A RUN THAT COULD NOT READ IT DOES NOT ANSWER 200.
     *
     * Withholding the stamp is not enough on its own: the platform surfaces a
     * status, nobody reads a 200 body, and "the mint exclusion cannot be
     * enforced" would have sat silent until `bank-pull-stale` fired a day and a
     * half later. Same convention as every other failure on this route — `ok:
     * false` is a 500.
     *
     * `summary.ok` is set false by the pull itself now, off
     * `conflictStoreUnreadable` above — it used to be set HERE, after the run,
     * which was too late to stop the window checkpoint the 500 was supposed to
     * prevent. The 500 below still follows from it.
     */
    if (conflictOutcome.reason) {
        await recordBlockedReason(conflictOutcome.reason);
    }
    /**
     * A FLOOD IS SAID OUT LOUD TOO. It leaves `ok` and `complete` true on
     * purpose — breaking the run parked a continuation that re-ran the same
     * flood forever — so this reason is the only immediate signal that fifty
     * transactions changed at once and nothing is minting over them.
     */
    if (summary.conflictFlood) {
        await recordBlockedReason(CONFLICT_FLOOD_REASON);
    }
    const stampWarranted = summary.ok && summary.complete && summary.clearedProbeOk && ambiguousCount === 0
        && quarantineHeld.length === 0 && !quarantineBlocked
        /**
         * THE STORE, NEVER THE CONFLICTS THEMSELVES — and the asymmetry with
         * the quarantine above is deliberate, so do not "tidy" it.
         *
         * An outstanding restatement does NOT appear here. The stored row is
         * equally stale whether this stamp lands or not, so withholding it buys
         * no correctness and costs every other line's receipts — which is the
         * eleven-day freeze this whole change exists to end. What does block is
         * a store this run could not read or write, because that is precisely
         * the state in which the mint exclusion above cannot be enforced.
         */
        && conflictOutcome.ok
        /**
         * AND NOT A FLOOD. Fifty restatements in one run is something systemic —
         * a changed hash function, a changed descriptor format — not a person
         * editing a transaction, and certifying the register as current over it
         * would use the quarantine mechanism to hide a real bug. It does not
         * fail the run (that wedged the continuation); it withholds the two
         * things that would act on the picture: this stamp, and the mint.
         */
        && !summary.conflictFlood
        && !summary.uncertified;
    /**
     * A FAILED STAMP IS A FAILED RUN (round-36 gate, finding 4).
     *
     * This write is the run's actual output — the clock the chaser reads to
     * decide whether the register it is about to certify is current. Logging the
     * failure and answering 200 meant the platform surfaced nothing, nobody
     * looked, and the first sign was `bank-pull-stale` thirty-six hours later on
     * a pull that had been working perfectly. 503, because it is exactly that:
     * the work landed, the record of it did not, and retrying is the fix.
     */
    let stampFailed = false;
    if (stampWarranted) {
        try {
            await commitFreshnessStamp(new Date().toISOString());
        } catch (error) {
            stampFailed = true;
            summary.ok = false;
            summary.reason = "freshness-stamp-failed";
            console.error("[cron/bank-register-pull] last-success write failed", error instanceof Error ? error.message : "UnknownError");
        }
    }
    /**
     * WHAT A RUN THAT DID NOT DISCHARGE ITS OBLIGATIONS LEAVES BEHIND.
     *
     * Both flags are only ever SET here; neither is ever cleared on this path
     * (round-37 gate, finding 2). `stampPending` is released by the stamp
     * transaction, and `continuationPending` by the state save of a run that
     * completed the picture — the two writes that are actually evidence the
     * work is done.
     *
     * The second flag closes the other half of that finding: a failed run skips
     * the state save entirely — deliberately, since its high-water mark must not
     * advance over rows it never stored — so nothing recorded that the register
     * still needs reading, and every later slot answered `nothing-in-progress`.
     * A failure IS unfinished work. The 500 this run returns is what surfaces
     * the cause; this is what brings a slot back for it.
     */
    const statePatch: Record<string, unknown> = {};
    if (stampFailed) statePatch.stampPending = true;
    /**
     * EXCEPT THE ONE FAILURE RE-RUNNING CANNOT REPAIR.
     *
     * A corrupt conflict-store row does not heal itself: every one of the day's
     * 44 continuation slots would re-read the same unparseable value, turn into
     * a full pull, and fail again. Only a person can fix it, and the 500 plus
     * `bank-conflict-unreadable` is what tells them. The nightly run still comes
     * back on its own. An UNWRITABLE store is the opposite case — a transient KV
     * write failure — and keeps the continuation.
     *
     * "Only" is NOT read off `summary.error` alone. First writer wins, so the
     * unreadable store owning that field proves only that nothing failed BEFORE
     * it — it says nothing about work this run left unfinished without failing,
     * which does not set `error` at all. Each such case is checked by name:
     *
     *  - `reconciled.chunkErrors` — a rolled-back chunk IS a failure, and
     *    reconcile is the only step that still runs once `ok` is false (the
     *    mint and the checkpoint are both gated on it), so it can be the
     *    second failure that `error` never mentions.
     *  - `reconciled.remaining` — links this run did not attempt. Not a
     *    failure (`error` stays "conflict-store-unreadable"), but a backlog a
     *    later pass genuinely drains, because the links it writes are durable
     *    whatever the conflict store does.
     *  - `summary.continues` — the pull hit its budget mid-window and set no
     *    `error` either. Unfinished work by definition.
     *
     * LIMITATION, stated rather than designed around: `summary.ok` is false
     * here, so the pull skips its window-state save and neither `continueAfter`
     * nor `reconcileRemaining` is persisted. The continuation slot therefore
     * re-plans the same window from the same mark. That still advances the
     * reconcile backlog (linking writes rows), but a budget-truncated run
     * re-ingests from the window's start and can stop at the same place. It is
     * re-armed anyway, because "unfinished work gets a slot" is the rule, and
     * withholding one leaves the work waiting for the nightly run.
     */
    const unreadableStoreIsTheOnlyFailure = summary.conflictStore === "unreadable"
        && summary.error === "conflict-store-unreadable"
        && !!summary.reconciled
        && (summary.reconciled.chunkErrors ?? 0) === 0
        && (summary.reconciled.remaining ?? 0) === 0
        && !summary.continues;
    if (!summary.ok && !unreadableStoreIsTheOnlyFailure) {
        statePatch.continuationPending = true;
        statePatch.continuationReason = "failed";
    }
    /**
     * AMBIGUITY IS UNFINISHED WORK TOO (round-43 gate, finding 5) — and it is
     * recorded by the state save inside `runBankRegisterPull`, not here
     * (round-45 gate, finding 4).
     *
     * It used to be a SECOND write, applied after that save had already stored
     * `continuationPending: false`. A crash in between left the freshness stamp
     * withheld and nothing scheduled to come back for it, which is the exact
     * state this obligation exists to prevent. The decision now commits with
     * the state it describes; the only thing left here is the case that save
     * never runs at all, below.
     */
    if (Object.keys(statePatch).length > 0) await mergeWindowState(statePatch);

    const status = stampFailed ? 503 : summary.ok ? 200 : 500;
    return NextResponse.json(summary, { status });
}
