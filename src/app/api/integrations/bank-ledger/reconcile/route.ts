import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
    normalizePayee,
    reconcileCrossSource,
    reconcileObservations,
    reconcileScanSince,
    type ReconcileObservation,
    type ReconcileBankLine,
    type ReconcileLink,
    type ReconcileAmbiguousGroup,
    type ReconcilePairedGroup,
} from "@/lib/bank-ledger";
import { guardAndLinkObservation, lockBankLineIdentity, toExpectedSnapshot, type GuardedReconcileLink } from "@/lib/bank-reconcile-guard";
import { BANK_PULL_CONFLICT_KEY, parseBankPullConflicts } from "@/lib/pipeline-health";
import { bumpBankLedgerEpoch } from "@/lib/bank-ledger-epoch";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Bank ledger cross-source reconciliation (Receipt Automation Phase 1,
 * Codex peer-review round-2 + round-3 amendments). Links not-yet-reconciled
 * QBO_REGISTER observations (BankLineObservation.bankLineId === null) to a
 * canonical BankLine — the explicit, separate step promised by the ingest
 * route's module comment; never an ingest-time side effect.
 *
 * Planning (reconcileObservations, src/lib/bank-ledger.ts) is pure and
 * requires an EXACT account+postedDate+amountCents+normalizedPayee match
 * (plus checkNumber agreement whenever either side carries one) — amount and
 * date alone are zero confidence (see the Chevron/Cash App wrong-match
 * lesson in docs/RECEIPT-AUTOMATION-PHASES.md). An observation or candidate
 * with an empty normalizedPayee (the EXCEPTION case) never matches anything.
 * A match key shared by more than one observation and/or more than one
 * candidate BankLine is AMBIGUOUS — reconcileObservations() leaves every
 * member of that group unmatched and reports it back in `ambiguous` rather
 * than guessing a pairing by input order (Codex round-3, defect 1). The one
 * exception is EQUAL cardinality on both sides, which is paired
 * deterministically in sorted order and reported in `pairedByOrder` (Codex
 * PR #443 gate round 33, finding 2 — see reconcileObservations for why that
 * is a rule rather than a guess).
 *
 * THAT EXACT KEY ALMOST NEVER HOLDS ACROSS SOURCES, because QuickBooks stores a
 * reformatted copy of the bank's descriptor. So whatever the exact tier did not
 * touch then goes through `reconcileCrossSource` (src/lib/bank-ledger.ts): same
 * account+date+amount AND an equal check number or card-authorization tail,
 * unique on both sides. Those links carry `basis: "cross-source"` so the
 * persistence guard re-verifies THAT rule. What it cannot pair is returned as
 * `crossSourceUnresolved`, which is NOT `ambiguous` and never gates anything:
 * rails with no corroborator (ACH, payroll, deposits) are its normal residue.
 *
 * THE SCAN IS BOUNDED (same gate, same finding). It used to read every
 * unlinked observation and every candidate line in the table, so one
 * unresolvable duplicate group from any month past blocked the nightly pull's
 * freshness stamp permanently — and with it every owner's chase cards. The
 * caller supplies a `ReconcileScope`: `since` bounds what is read, and
 * `window` says which part of what came back is THIS run's responsibility.
 *
 * Persistence writes proposed links in bounded CHUNKS (Codex round-3, new
 * blocker) — the earlier implementation loaded every eligible row and ran up
 * to three statements per link inside ONE interactive transaction with no
 * explicit timeout, which Prisma defaults to 5s; a large backlog would time
 * out and roll back the entire run. Each chunk now gets its own transaction
 * with an explicit timeout, and a chunk that fails (timeout, connection
 * loss, anything not already handled per-link below) is reported as a
 * per-chunk error WITHOUT rolling back chunks that already committed.
 *
 * A single invocation only RUNS a bounded number of those chunks (Codex
 * round-4 fix 3) — sequential chunks at 20s each could otherwise still run
 * long enough for the platform to kill the request (maxDuration = 60) after
 * some chunks already committed, silently dropping chunkErrors and any
 * links past the kill point from the response entirely. Capping chunks per
 * invocation keeps worst case (RECONCILE_MAX_CHUNKS_PER_INVOCATION *
 * RECONCILE_TX_TIMEOUT_MS) comfortably inside the platform's budget, so a
 * response — success, exceptions, or chunkErrors — is always returned.
 * Links beyond the cap are reported back as `remaining` (never attempted
 * this invocation, not a failure) so the caller can re-invoke to resume;
 * chunks already committed in this or an earlier invocation stay committed
 * either way.
 *
 * Within a chunk, each link is wrapped in its own SAVEPOINT: a unique-index
 * violation on one link (the partial unique index caps each canonical
 * BankLine at one linked observation per source — see prisma/schema.prisma)
 * rolls back only that link via ROLLBACK TO SAVEPOINT (followed by RELEASE
 * SAVEPOINT, so the released resources don't linger for the rest of the
 * transaction — Codex round-3 should-fix) and is reported back as an
 * exception, rather than aborting every other valid link in the same chunk.
 * This is the standard Postgres pattern for "best-effort batch inside one
 * transaction, tolerate individual conflicts" — Prisma's interactive
 * transactions don't expose savepoints directly, so this issues them via
 * $executeRawUnsafe on the transaction client.
 *
 * Auth: x-ingest-key header must equal BANK_LEDGER_INGEST_SECRET, the same
 * shared-secret contract as the ingest route.
 */

const MAX_ACCOUNT_LEN = 64;

// Bounded so one interactive transaction never has to carry an unbounded
// number of statements against Prisma's 5s default transaction timeout
// (Codex round-3 new blocker). An exact link costs 6 statements (SAVEPOINT,
// two FOR UPDATE reads, the claim check, updateMany, RELEASE or ROLLBACK TO),
// so 200 links is up to 1,200 statements per chunk inside
// RECONCILE_TX_TIMEOUT_MS below.
const RECONCILE_CHUNK_SIZE = 200;
// A cross-source link costs 8 (the same 6 plus the guard's two slot reads for
// uniqueness), and the first night after this tier ships brings a whole
// backlog of them at once. 50 per chunk is 400 statements, a third of an exact
// chunk; with RECONCILE_MAX_CHUNKS_PER_INVOCATION that is 100 links per run,
// and `remaining` carries the rest to the continuation runs that follow.
const RECONCILE_CROSS_SOURCE_CHUNK_SIZE = 50;
const RECONCILE_TX_TIMEOUT_MS = 20_000;

/** The chunk size for one persist call: the smaller cross-source size as soon as any link in it is cross-source. */
export function reconcileChunkSize(links: ReadonlyArray<{ basis?: "cross-source" }>): number {
    return links.some(link => link.basis === "cross-source") ? RECONCILE_CROSS_SOURCE_CHUNK_SIZE : RECONCILE_CHUNK_SIZE;
}

// Codex round-4 fix 3: bounds how many chunks a SINGLE invocation runs, so
// worst case (2 * 20s = 40s) stays comfortably under maxDuration = 60 even
// with sequential chunks and no early platform kill. Links beyond the cap
// are reported as `remaining` for the caller to resume with another call —
// never silently dropped or half-processed without a returned response.
const RECONCILE_MAX_CHUNKS_PER_INVOCATION = 2;

export interface ReconcileExceptionResult {
    observationId: string;
    bankLineId: string;
    reason: string;
}

export interface ReconcileChunkError {
    chunkIndex: number;
    linkCount: number;
    error: string;
}

export interface PersistedReconciliation {
    linked: string[];
    exceptions: ReconcileExceptionResult[];
    chunkErrors: ReconcileChunkError[];
    /** Links not yet attempted this invocation because RECONCILE_MAX_CHUNKS_PER_INVOCATION was reached (Codex round-4 fix 3) — never a failure, just work the caller should re-invoke to resume. 0 when every proposed link was attempted. */
    remaining: number;
}

/**
 * Pure chunk orchestration (no I/O of its own — `runChunk` does the real
 * work) so it can be unit tested without a live database: splits `links`
 * into bounded chunks, runs each via `runChunk`, and merges results ONLY for
 * chunks that succeed. A chunk whose `runChunk` call throws is recorded in
 * `chunkErrors` and its links are left out of `linked`/`exceptions` entirely
 * — the real implementation runs each chunk in its own transaction, so a
 * thrown error there means that chunk's transaction rolled back and none of
 * its links actually persisted; reporting them as linked/excepted here would
 * lie about what's in the database. Chunks that already succeeded are
 * unaffected by a later chunk's failure.
 *
 * `maxChunks` (Codex round-4 fix 3) stops the loop after that many chunks
 * have been RUN (attempted — success or chunkError both count), regardless
 * of how many links remain; the un-run links are reported back via
 * `remaining` rather than attempted. Defaults to unbounded so any other
 * caller/test that doesn't pass it keeps running every chunk in one call.
 */
export async function persistLinksInChunks<L extends ReconcileLink>(
    links: L[],
    chunkSize: number,
    runChunk: (chunk: L[], chunkIndex: number) => Promise<{ linked: string[]; exceptions: ReconcileExceptionResult[] }>,
    maxChunks: number = Infinity,
    /**
     * `deadlineAt` is an ABSOLUTE epoch-ms instant this loop must not start a
     * chunk after — the caller's wall clock, already reduced by its own
     * checkpoint reserve. Un-started chunks come back in `remaining`, exactly
     * like the `maxChunks` cap: two different reasons to stop, one honest
     * report. Absent means no deadline, which is every caller but the cron.
     */
    options: { deadlineAt?: number; now?: () => number } = {},
): Promise<PersistedReconciliation> {
    const linked: string[] = [];
    const exceptions: ReconcileExceptionResult[] = [];
    const chunkErrors: ReconcileChunkError[] = [];
    const now = options.now ?? (() => Date.now());

    let attempted = 0;
    let chunksRun = 0;
    for (let start = 0; start < links.length && chunksRun < maxChunks; start += chunkSize) {
        // Checked BEFORE the chunk, never during: a chunk is one transaction
        // and abandoning it half way is not a thing this can do.
        if (options.deadlineAt !== undefined && now() >= options.deadlineAt) break;
        const chunk = links.slice(start, start + chunkSize);
        const chunkIndex = Math.floor(start / chunkSize);
        try {
            const result = await runChunk(chunk, chunkIndex);
            linked.push(...result.linked);
            exceptions.push(...result.exceptions);
        } catch (error) {
            chunkErrors.push({
                chunkIndex,
                linkCount: chunk.length,
                error: error instanceof Error ? error.message : String(error),
            });
        }
        attempted += chunk.length;
        chunksRun++;
    }

    return { linked, exceptions, chunkErrors, remaining: links.length - attempted };
}

/**
 * WHAT ONE RECONCILE RUN IS ALLOWED TO SEE, and which part of it is THIS run's
 * responsibility (Codex PR #443 gate round 33, finding 2).
 *
 * `since` bounds the scan. Without it every run re-read the whole of history,
 * so a single unresolvable duplicate group from any month blocked the nightly
 * pull's freshness stamp permanently, and with it every owner's chase cards.
 *
 * `window` splits what comes back. Ambiguity whose postedDate falls inside the
 * window this run just pulled is ambiguity this run created or touched, and it
 * must block the stamp — the register really is not settled. Ambiguity older
 * than the window is residue somebody has not resolved yet: reported, watched,
 * and NOT a reason to withhold today's cards. `null` means "treat everything
 * found as current", which is the honest answer for the manual POST — it has no
 * window and stamps nothing.
 */
export interface ReconcileScope {
    /** Oldest postedDate (YYYY-MM-DD) the scan may read. */
    since: string;
    window: { startDate: string; endDate: string } | null;
}

export interface BankLedgerReconcileHandlerDependencies {
    getIngestSecret(): string | undefined;

    /** Not-yet-linked QBO_REGISTER observations at or after `since`, optionally scoped to one account. normalizedPayee is derived from rawDescriptor here (BankLineObservation has no stored normalizedPayee column). */
    findUnlinkedQboObservations(account: string | null, since: string): Promise<ReconcileObservation[]>;

    /** Candidate canonical BankLines at or after `since` with no QBO_REGISTER observation linked yet, optionally scoped to one account. */
    findCandidateBankLines(account: string | null, since: string): Promise<ReconcileBankLine[]>;

    /** Writes links in bounded chunks, up to RECONCILE_MAX_CHUNKS_PER_INVOCATION per call (see the module comment); a per-link unique-index conflict is caught and reported as an exception, a whole-chunk failure is reported as a chunk error, and any links past the per-invocation cap are reported in `remaining` — none of these fail the whole run. */
    /** Links arrive enriched with the exact match-key snapshots the planner saw (src/lib/bank-reconcile-guard.ts); the real adapter re-verifies both rows under lock and refuses a stale plan without linking. */
    persistLinks(links: GuardedReconcileLink[], deadlineAt?: number): Promise<PersistedReconciliation>;

    /**
     * The qbTxnIds in the restatement conflict store, which the cross-source tier
     * must never link (bank-source-refresh refuses a linked observation, so a
     * link would block that conflict's repair). `null` means the store could not
     * be read, and the tier is then skipped rather than run blind. Absent (tests)
     * means no conflicts.
     */
    readRestatementConflictIds?(): Promise<string[] | null>;
}

function ambiguousForResponse(ambiguous: ReconcileAmbiguousGroup[]) {
    return ambiguous.map(g => ({
        account: g.account,
        postedDate: g.postedDate,
        amountCents: g.amountCents,
        normalizedPayee: g.normalizedPayee,
        checkNumber: g.checkNumber,
        observationIds: g.observationIds,
        bankLineIds: g.bankLineIds,
    }));
}

/**
 * The stable, human-readable name of one ambiguous group — the fields of its
 * match key, in the key's own order. This is what pipeline-health reports
 * alongside the count, so "there are three of these" comes with "and here is
 * which three" rather than sending somebody hunting through the table.
 */
export function ambiguousGroupKey(group: ReconcileAmbiguousGroup): string {
    return [group.account, group.postedDate, String(group.amountCents), group.normalizedPayee, group.checkNumber ?? "-"].join("|");
}

function pairedForResponse(paired: ReconcilePairedGroup[]) {
    return paired.map(g => ({
        account: g.account,
        postedDate: g.postedDate,
        amountCents: g.amountCents,
        normalizedPayee: g.normalizedPayee,
        checkNumber: g.checkNumber,
        basis: g.basis,
        pairs: g.pairs,
    }));
}

/** True when a group's postedDate lies inside the window this run pulled. A null window claims everything. */
function isInWindow(group: ReconcileAmbiguousGroup, window: ReconcileScope["window"]): boolean {
    if (!window) return true;
    return group.postedDate >= window.startDate && group.postedDate <= window.endDate;
}

export function createBankLedgerReconcileHandlers(dependencies: BankLedgerReconcileHandlerDependencies) {
    /**
     * Plan + persist for one scope. `account: null` means every account.
     * Split out of POST so an IN-PROCESS caller (the nightly
     * `/api/cron/bank-register-pull`) runs the SAME planning and the SAME
     * chunked writes rather than a second implementation. POST keeps every
     * one of its body/scope validations — this is reached only after them.
     */
    async function runReconcile(account: string | null, deadlineAt?: number, scope?: ReconcileScope) {
        // No scope means a caller that did not plan a window — the manual POST,
        // or a test. It still gets the bounded scan (an unbounded one is the
        // defect), and every group it finds counts as current.
        const effective: ReconcileScope = scope ?? { since: reconcileScanSince(null, new Date()), window: null };
        const [observations, bankLines] = await Promise.all([
            dependencies.findUnlinkedQboObservations(account, effective.since),
            dependencies.findCandidateBankLines(account, effective.since),
        ]);

        const exact = reconcileObservations(observations, bankLines);
        const { ambiguous: allAmbiguous, pairedByOrder } = exact;
        // Tier 2, over only what the exact tier left untouched, never over a
        // restatement conflict, and not at all when the conflict store is
        // unreadable (the same refusal the mint makes).
        const conflictIds = dependencies.readRestatementConflictIds ? await dependencies.readRestatementConflictIds() : [];
        const conflicts = new Set(conflictIds ?? []);
        const crossSource = conflictIds === null
            ? { links: [], unresolved: [] }
            : reconcileCrossSource(observations, bankLines, exact, conflicts);
        const crossSourceSkipped = conflictIds === null ? "conflict-store-unreadable" : null;
        const crossSourceExcludedForConflict = observations.filter(o => o.bankLineId === null && !!o.qbTxnId && conflicts.has(o.qbTxnId)).length;
        const crossSourceUnresolvedObservationIds = crossSource.unresolved.flatMap(group => group.leftIds);
        const proposed: Array<ReconcileLink & { basis?: "cross-source" }> = [...exact.links, ...crossSource.links];
        // Logged, and deliberately NOT folded into `ambiguous`: rows with no
        // corroborator (ACH, payroll, deposits) are this tier's normal residue,
        // and counting them would withhold the pull's freshness stamp, and with
        // it every owner's cards, for good.
        if (crossSource.links.length > 0 || crossSource.unresolved.length > 0 || crossSourceSkipped) {
            console.log("[bank-ledger/reconcile] cross-source tier", JSON.stringify({
                proposed: crossSource.links.length,
                unresolvedObservationIds: crossSourceUnresolvedObservationIds,
                excludedForConflict: crossSourceExcludedForConflict,
                skipped: crossSourceSkipped,
            }));
        }
        if (crossSourceSkipped) console.error("[bank-ledger/reconcile] cross-source tier skipped: restatement conflict store unreadable");
        const crossSourceReport = {
            crossSource: crossSource.links,
            crossSourceUnresolved: crossSource.unresolved,
            crossSourceUnresolvedObservationIds,
            crossSourceExcludedForConflict,
            crossSourceSkipped,
        };
        const ambiguous = allAmbiguous.filter(g => isInWindow(g, effective.window));
        const ambiguousStale = allAmbiguous.filter(g => !isInWindow(g, effective.window));
        if (proposed.length === 0) {
            return {
                proposed: 0,
                linked: 0,
                exceptions: [] as ReconcileExceptionResult[],
                ambiguous,
                ambiguousStale,
                pairedByOrder,
                ...crossSourceReport,
                crossSourceLinked: 0,
                chunkErrors: [] as ReconcileChunkError[],
                remaining: 0,
                scannedSince: effective.since,
            };
        }

        // Enrich each proposed link with the EXACT rows the planner read, so
        // persistence can refuse a link whose inputs moved in between (a source
        // refresh, a restatement, a descriptor rewrite). The pure planner and
        // its outputs are untouched; this is an additional optional shape.
        const observationById = new Map(observations.map(o => [o.id, o]));
        const bankLineById = new Map(bankLines.map(l => [l.id, l]));
        const enriched: GuardedReconcileLink[] = proposed.map(link => ({
            ...link,
            expectedObservation: toExpectedSnapshot(observationById.get(link.observationId)),
            expectedBankLine: toExpectedSnapshot(bankLineById.get(link.bankLineId)),
        }));
        const result = await dependencies.persistLinks(enriched, deadlineAt);
        const crossObservationIds = new Set<string>(crossSource.links.map(link => link.observationId));
        return {
            proposed: proposed.length,
            linked: result.linked.length,
            exceptions: result.exceptions,
            ambiguous,
            ambiguousStale,
            pairedByOrder,
            ...crossSourceReport,
            // What actually PERSISTED of the tier's proposals (the guard can refuse some).
            crossSourceLinked: result.linked.filter(id => crossObservationIds.has(id)).length,
            chunkErrors: result.chunkErrors,
            remaining: result.remaining,
            scannedSince: effective.since,
        };
    }

    return {
        runReconcile,

        async POST(request: Request) {
            const secret = dependencies.getIngestSecret();
            if (!secret || request.headers.get("x-ingest-key") !== secret) {
                return NextResponse.json({ ok: false, reason: "unauthorized" }, { status: 401 });
            }

            // Strict body contract (Codex round-3 should-fix): a reconcile run
            // must always be explicitly scoped, either to one account or,
            // deliberately, to all of them — there is no implicit default.
            // This rejects a missing body, a JSON `null`, any non-object body,
            // an unrecognized field (a typo'd "acount" silently falling
            // through to a global run), and a body carrying neither `account`
            // nor `all` (or both).
            const rawBody = await request.text();
            if (!rawBody.trim()) {
                return NextResponse.json({ ok: false, reason: "missing-body" }, { status: 400 });
            }

            let bodyUnknown: unknown;
            try {
                bodyUnknown = JSON.parse(rawBody);
            } catch {
                return NextResponse.json({ ok: false, reason: "invalid-json" }, { status: 400 });
            }
            if (bodyUnknown === null || typeof bodyUnknown !== "object" || Array.isArray(bodyUnknown)) {
                return NextResponse.json({ ok: false, reason: "invalid-body" }, { status: 400 });
            }

            const body = bodyUnknown as { account?: unknown; all?: unknown };
            const knownFields = new Set(["account", "all"]);
            const unknownField = Object.keys(body).find(field => !knownFields.has(field));
            if (unknownField) {
                return NextResponse.json({ ok: false, reason: "unknown-field", field: unknownField }, { status: 400 });
            }

            const hasAccount = body.account !== undefined;
            const hasAll = body.all !== undefined;
            if (hasAccount === hasAll) {
                // Neither present, or both present — the run must be scoped by
                // exactly one of the two, never implicitly and never both.
                return NextResponse.json({ ok: false, reason: "missing-scope" }, { status: 400 });
            }

            let account: string | null = null;
            if (hasAll) {
                if (body.all !== true) {
                    return NextResponse.json({ ok: false, reason: "invalid-all" }, { status: 400 });
                }
            } else {
                if (typeof body.account !== "string" || !body.account.trim() || body.account.length > MAX_ACCOUNT_LEN) {
                    return NextResponse.json({ ok: false, reason: "invalid-account" }, { status: 400 });
                }
                account = body.account.trim();
            }

            const result = await runReconcile(account);
            return NextResponse.json({
                ok: true,
                proposed: result.proposed,
                linked: result.linked,
                exceptions: result.exceptions,
                ambiguous: ambiguousForResponse(result.ambiguous),
                // Which links this run INFERRED from equal cardinality rather
                // than proved from a unique match. Reported so an operator can
                // see the difference; `ambiguousStale` is omitted because the
                // manual route carries no window and so can never produce one.
                pairedByOrder: pairedForResponse(result.pairedByOrder),
                chunkErrors: result.chunkErrors,
                // Codex round-4 fix 3: links not attempted this invocation
                // because RECONCILE_MAX_CHUNKS_PER_INVOCATION was reached — the
                // caller should re-invoke (same scope) to resume; 0 means every
                // proposed link was attempted (linked, excepted, or chunk-errored).
                remaining: result.remaining,
            });
        },
    };
}

function isUniqueConstraintError(error: unknown): boolean {
    return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/** The raw-SQL capability one chunk transaction needs (savepoints). */
export interface ReconcileChunkTx {
    $executeRawUnsafe(query: string, ...values: unknown[]): Promise<unknown>;
}

/** The I/O one chunk performs, injectable so lock ORDER is testable without a database. */
export interface ReconcileChunkIo<Tx extends ReconcileChunkTx> {
    lockBankLineIdentity(tx: Tx): Promise<unknown>;
    bumpBankLedgerEpoch(tx: Tx): Promise<void>;
    guardAndLinkObservation(tx: Tx, link: GuardedReconcileLink): Promise<{ ok: true } | { ok: false; reason: string }>;
    isUniqueConstraintError(error: unknown): boolean;
}

/**
 * The body of ONE chunk transaction. Order is the contract:
 *
 *   1. the bank-line identity lock (once per chunk),
 *   2. `bumpBankLedgerEpoch` — BEFORE any row lock or link mutation, in this
 *      same transaction (bank-ledger-epoch.ts: the bump must precede the
 *      `BankLine` writes it fences, so a chaser fencing now blocks on this
 *      transaction and then sees the new value). One bump per chunk, taken
 *      even if every link in the chunk ends up refused — conservative
 *      invalidation, accepted on purpose over extra savepoint machinery.
 *   3. per-link SAVEPOINT / guard-and-link / RELEASE or ROLLBACK TO.
 *
 * A non-unique-index error propagates and rolls the whole chunk back —
 * bump included, since they share the transaction.
 */
export async function runReconcileChunk<Tx extends ReconcileChunkTx>(
    tx: Tx,
    chunk: GuardedReconcileLink[],
    chunkIndex: number,
    io: ReconcileChunkIo<Tx>,
): Promise<{ linked: string[]; exceptions: ReconcileExceptionResult[] }> {
    const chunkLinked: string[] = [];
    const chunkExceptions: ReconcileExceptionResult[] = [];

    // Once per chunk, never per link: serializes this chunk against
    // every other bank-line identity writer (ingest, descriptor
    // refresh, source refresh) so a row cannot move between the
    // guard's re-read and the CAS below.
    await io.lockBankLineIdentity(tx);
    await io.bumpBankLedgerEpoch(tx);
    for (let i = 0; i < chunk.length; i++) {
        const link = chunk[i];
        const savepoint = `bank_ledger_reconcile_${chunkIndex}_${i}`;
        await tx.$executeRawUnsafe(`SAVEPOINT "${savepoint}"`);
        try {
            // Locks BOTH rows FOR UPDATE, re-verifies them against
            // the planner's snapshots and the match rule, confirms
            // the observation is still unlinked and the candidate
            // still has no QBO observation, then CASes the link.
            // A plan whose inputs moved is reported as
            // "stale-reconcile-plan" and is NOT counted as linked.
            const guard = await io.guardAndLinkObservation(tx, link);
            if (!guard.ok) {
                await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT "${savepoint}"`);
                await tx.$executeRawUnsafe(`RELEASE SAVEPOINT "${savepoint}"`);
                chunkExceptions.push({ observationId: link.observationId, bankLineId: link.bankLineId, reason: guard.reason });
                continue;
            }
            await tx.$executeRawUnsafe(`RELEASE SAVEPOINT "${savepoint}"`);
            chunkLinked.push(link.observationId);
        } catch (error) {
            if (io.isUniqueConstraintError(error)) {
                // The partial unique index on (source, bankLineId) —
                // this canonical BankLine already has a QBO
                // observation linked (a concurrent run won the
                // race). Roll back just this link and keep
                // processing the rest of the chunk.
                await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT "${savepoint}"`);
                await tx.$executeRawUnsafe(`RELEASE SAVEPOINT "${savepoint}"`);
                chunkExceptions.push({ observationId: link.observationId, bankLineId: link.bankLineId, reason: "bank-line-already-claimed" });
                continue;
            }
            throw error;
        }
    }

    return { linked: chunkLinked, exceptions: chunkExceptions };
}

const handlers = createBankLedgerReconcileHandlers({
    getIngestSecret: () => process.env.BANK_LEDGER_INGEST_SECRET,

    findUnlinkedQboObservations: async (account, since) => {
        const rows = await prisma.bankLineObservation.findMany({
            // `postedDate` is a @db.Date at UTC midnight, so the boundary day
            // itself is included rather than shaved off by an instant.
            where: { source: "QBO_REGISTER", bankLineId: null, postedDate: { gte: new Date(`${since}T00:00:00Z`) }, ...(account ? { account } : {}) },
            select: { id: true, account: true, postedDate: true, amountCents: true, rawDescriptor: true, checkNumber: true, bankLineId: true, sourceLineId: true },
        });
        return rows.map(r => ({
            id: r.id,
            account: r.account,
            postedDate: r.postedDate.toISOString().slice(0, 10),
            amountCents: r.amountCents,
            normalizedPayee: normalizePayee(r.rawDescriptor),
            checkNumber: r.checkNumber,
            bankLineId: r.bankLineId,
            // On a QBO_REGISTER row this IS the QuickBooks transaction id.
            qbTxnId: r.sourceLineId,
            rawDescriptor: r.rawDescriptor,
        }));
    },

    findCandidateBankLines: async (account, since) => {
        const rows = await prisma.bankLine.findMany({
            where: {
                ...(account ? { account } : {}),
                postedDate: { gte: new Date(`${since}T00:00:00Z`) },
                observations: { none: { source: "QBO_REGISTER" } },
            },
            select: { id: true, account: true, postedDate: true, amountCents: true, normalizedPayee: true, checkNumber: true, rawDescriptor: true, sourceOfRecord: true },
        });
        return rows.map(r => ({
            id: r.id,
            account: r.account,
            postedDate: r.postedDate.toISOString().slice(0, 10),
            amountCents: r.amountCents,
            normalizedPayee: r.normalizedPayee,
            checkNumber: r.checkNumber,
            rawDescriptor: r.rawDescriptor,
            sourceOfRecord: r.sourceOfRecord,
        }));
    },

    readRestatementConflictIds: async () => {
        // The same record the pull's mint exclusion is built from. A row that
        // exists but does not parse is NOT "no conflicts": null, and the
        // cross-source tier is skipped.
        try {
            const row = await prisma.automationSetting.findUnique({ where: { key: BANK_PULL_CONFLICT_KEY } });
            const parsed = parseBankPullConflicts(row?.value);
            return parsed === null ? null : parsed.map(entry => entry.qbTxnId);
        } catch (error) {
            console.error("[bank-ledger/reconcile] conflict store read failed", error instanceof Error ? error.message : "UnknownError");
            return null;
        }
    },

    persistLinks: async (links, deadlineAt) => {
        return persistLinksInChunks(links, reconcileChunkSize(links), async (chunk, chunkIndex) => {
            return prisma.$transaction(
                tx => runReconcileChunk<Prisma.TransactionClient>(tx, chunk, chunkIndex, {
                    lockBankLineIdentity,
                    bumpBankLedgerEpoch,
                    guardAndLinkObservation,
                    isUniqueConstraintError,
                }),
                { timeout: RECONCILE_TX_TIMEOUT_MS },
            );
        }, RECONCILE_MAX_CHUNKS_PER_INVOCATION, { deadlineAt });
    },
});

/** Production-wired handlers, exported for the in-process cron caller. */
export const bankLedgerReconcileHandlers = handlers;

export async function POST(request: Request) {
    return handlers.POST(request);
}
