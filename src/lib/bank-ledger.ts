import { createHash } from "node:crypto";

/**
 * Bank ledger persistence (Phase 1 of docs/RECEIPT-AUTOMATION-PHASES.md,
 * "Persistence decision" + Codex peer-review round-1 amendments): a durable,
 * append-only BankLine identity per statement transaction (the statement is
 * true north), matched by payee TEXT + rails rather than amount+date alone.
 * This module holds the pure building blocks shared by the ingest endpoint
 * (normalization, hashing, validation, reconciliation) and covered directly
 * by unit tests — no I/O, no Prisma.
 */

// ── Payee normalization ──────────────────────────────────────────────────

/**
 * Uppercases a raw bank descriptor and strips the card-network / POS / ACH
 * "rail" noise (auth codes, masked account tails, phone numbers, SEC codes)
 * so near-identical descriptors for the same vendor collapse to the same
 * normalized string. This is deliberately conservative — it does NOT build a
 * vendor alias/DBA map (that is Phase-2+ scope per the phases doc) — so
 * store numbers, cities, and states are usually left in place.
 *
 * Can return "" for a descriptor consisting entirely of stripped rail
 * metadata. Callers must not treat "" as a normal identity — the ingest
 * route flags it EXCEPTION rather than persisting a silently-empty payee.
 */
export function normalizePayee(raw: string): string {
    if (!raw) return "";

    let s = raw.toUpperCase();

    // Descriptors from the PDF activity table are multi-line cells; collapse
    // to a single line before applying the rest of the rules.
    s = s.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();

    // Cut everything from a recognized rail marker onward — the rail
    // metadata (terminal id, auth date/time, location) is never part of the
    // payee's identity.
    const cutMarkers = [
        / POS DEB\b.*$/,
        / POS CRE\b.*$/,
        / DBT CRD\b.*$/,
        / INT FEE\b.*$/,
    ];
    for (const marker of cutMarkers) {
        s = s.replace(marker, "");
    }

    // Masked account tails, e.g. "*****3255001".
    s = s.replace(/\*{3,}\d+/g, "");
    // Explicit card-reference tokens, e.g. "C#6098", "C# 6098".
    s = s.replace(/\bC#\s*\d+\b/g, "");
    // Phone numbers, e.g. "866-483-7521".
    s = s.replace(/\b\d{3}-\d{3}-\d{4}\b/g, "");
    // Standalone dates, e.g. "07/01/26" or "07/01/2026".
    s = s.replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, "");
    // Long reference/auth numbers (6+ consecutive digits).
    s = s.replace(/\b\d{6,}\b/g, "");
    // Trailing ACH SEC codes.
    s = s.replace(/\b(CCD|PPD|WEB|TEL|ARC|BOC)\s*$/, "");

    // Asterisks separate a vendor from a sub-merchant/payee name (e.g.
    // "CASH APP*KANDI SNYDER", "PAYPAL *CONSTRUCTIO") — keep both halves,
    // just drop the separator, since for person-to-person rails (Cash App,
    // PayPal) the name after the asterisk is the actual counterparty and
    // must not be discarded (see the Chevron/Cash App wrong-match lesson in
    // docs/RECEIPT-AUTOMATION-PHASES.md).
    s = s.replace(/\*/g, " ");

    s = s.replace(/\s+/g, " ").trim();
    s = s.replace(/[-,.]+$/, "").trim();

    return s;
}

// ── Versioned content hashing ────────────────────────────────────────────

/**
 * sha256(JSON.stringify([1, ...fields])) — a versioned, unambiguous
 * encoding. Replaces the earlier delimiter-joined ("|"-joined) hash, which
 * could produce deterministic serialization collisions for arbitrary
 * account/descriptor strings that themselves contain the delimiter. JSON
 * escapes strings, so no field can bleed into its neighbor, and the leading
 * version tag lets the encoding change later without silently colliding with
 * hashes computed under the old encoding.
 */
export function versionedHash(fields: unknown[]): string {
    return createHash("sha256").update(JSON.stringify([1, ...fields]), "utf8").digest("hex");
}

export interface StatementContentHashInput {
    account: string;
    /** YYYY-MM-DD */
    periodStart: string;
    /** YYYY-MM-DD */
    periodEnd: string;
    openingCents: number;
    closingCents: number;
    lines: Array<{
        postedDate: string;
        amountCents: number;
        rawDescriptor: string;
        checkNumber: string | null;
    }>;
}

/**
 * Content-addresses a full statement import: same account, period, balances,
 * and lines (in the same order) always produce the same hash. This is what
 * lets the ingest route treat a retried POST of the identical statement as a
 * no-op, and a differently-parsed or corrected statement for the same
 * account+period as a conflict (HTTP 409) rather than a silent overwrite.
 */
export function computeStatementContentHash(input: StatementContentHashInput): string {
    return versionedHash([
        input.account,
        input.periodStart,
        input.periodEnd,
        input.openingCents,
        input.closingCents,
        input.lines.map(l => [l.postedDate, l.amountCents, l.rawDescriptor, l.checkNumber]),
    ]);
}

export interface QboLineContentHashInput {
    /** YYYY-MM-DD */
    postedDate: string;
    amountCents: number;
    rawDescriptor: string;
    checkNumber: string | null;
}

/**
 * Trims and collapses internal whitespace so a purely representational
 * difference in how the same descriptor was re-transmitted (extra spaces,
 * leading/trailing whitespace) never changes the hash. Hashing-only — the
 * stored rawDescriptor itself is left verbatim.
 */
function normalizeDescriptorForHash(value: string): string {
    return value.trim().replace(/\s+/g, " ");
}

/** "" and whitespace-only are the same as "no check number" for hashing purposes — never a distinct identity from null. */
function normalizeCheckNumberForHash(value: string | null): string | null {
    if (value === null) return null;
    return value.trim() === "" ? null : value;
}

/**
 * Content-addresses a single QBO register line (everything about it EXCEPT
 * its durable identity, qbTxnId). Two sightings of the same qbTxnId with the
 * same hash are the same observation retried; a different hash under the
 * same qbTxnId is a conflict — QuickBooks never legitimately reassigns a
 * transaction id to different content, so that can only mean the puller
 * re-sent a corrected/edited row (or two different transactions collided on
 * an id), and either way the ingest route must reject it (409) rather than
 * silently keep the first-seen version or overwrite it.
 *
 * rawDescriptor whitespace and an empty-string vs. null checkNumber are
 * normalized BEFORE hashing (Codex round-3, defect 7b) so a representation-
 * only difference between two sightings of the same transaction can never
 * false-positive a 409 — only a genuine content change does.
 */
export function computeQboLineContentHash(input: QboLineContentHashInput): string {
    // CANONICAL IDENTITY, not descriptor text.
    //
    // Hashing the raw descriptor made a formatting change a RESTATEMENT: when
    // the pull stopped appending the QBO transaction type, every observation
    // stored under the old format ("LOWES #02516 Expense") hashed differently
    // from the same transaction re-read today ("LOWES #02516 POS DEB C#8516"),
    // so the ingest answered 409 and the nightly pull stalled on rows that had
    // not changed at all.
    //
    // What actually identifies a QuickBooks transaction is its amount, its
    // posted date, its check number and WHO it was with — so the payee is
    // canonicalized through the same `bankLineIdentityPayee` that reconcile,
    // minting and adoption use. A descriptor-only difference is then not a
    // content change, and the caller updates the stored text in place.
    return versionedHash([
        input.postedDate,
        input.amountCents,
        bankLineIdentityPayee({ memo: input.rawDescriptor }),
        normalizeCheckNumberForHash(input.checkNumber),
    ]);
}

/**
 * True when two sightings of one qbTxnId differ ONLY in descriptor text.
 *
 * Same identity, different words: not a restatement, just a better (or older)
 * rendering of the same transaction. The stored descriptor should move to the
 * newer text rather than the request being refused.
 */
export function isDescriptorOnlyChange(
    stored: QboLineContentHashInput,
    incoming: QboLineContentHashInput,
): boolean {
    if (computeQboLineContentHash(stored) !== computeQboLineContentHash(incoming)) return false;
    return normalizeDescriptorForHash(stored.rawDescriptor) !== normalizeDescriptorForHash(incoming.rawDescriptor);
}

// ── Validation helpers ────────────────────────────────────────────────────

/** Postgres INTEGER (int4) bounds — the column type backing every *Cents field. */
export const INT4_MIN = -2147483648;
export const INT4_MAX = 2147483647;

/** Number.isSafeInteger AND within Postgres INTEGER bounds. */
export function isSafeCents(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= INT4_MIN && value <= INT4_MAX;
}

/**
 * True Gregorian-calendar validation for a "YYYY-MM-DD" string — rejects
 * shapes the `^\d{4}-\d{2}-\d{2}$` regex alone would let through, such as
 * "2026-02-31" (JavaScript's Date silently rolls that over to March 3rd,
 * while the string — and therefore the hash/identity — still says the 31st).
 * Also rejects an implausible year so a swapped digit doesn't produce a
 * "valid" date a century away.
 */
export function isValidCalendarDate(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (year < 1900 || year > 2100) return false;
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// ── Statement semantic validation ────────────────────────────────────────

export interface StatementSemanticsInput {
    /** YYYY-MM-DD */
    periodStart: string;
    /** YYYY-MM-DD */
    periodEnd: string;
    openingCents: number;
    closingCents: number;
    lines: Array<{
        /** YYYY-MM-DD */
        postedDate: string;
        amountCents: number;
    }>;
}

export interface StatementSemanticsFailure {
    reason: "line-date-outside-period" | "balance-mismatch";
    index?: number;
    detail: string;
}

/**
 * Statement-level sanity checks that the per-field validators in the ingest
 * route can't catch on their own: every line's shape can be individually
 * valid (a real calendar date, an int4-safe amount) while the STATEMENT as a
 * whole is still wrong — a line dated outside the statement's own period, or
 * a set of lines whose signed sum doesn't reconcile openingCents to
 * closingCents. Both are checked (not just the first) so the route can
 * report every problem in one pass; the caller decides what to do with a
 * non-empty result (the ingest route rejects with 400 before writing
 * anything).
 */
export function validateStatementSemantics(input: StatementSemanticsInput): StatementSemanticsFailure[] {
    const failures: StatementSemanticsFailure[] = [];

    input.lines.forEach((line, index) => {
        if (line.postedDate < input.periodStart || line.postedDate > input.periodEnd) {
            failures.push({
                reason: "line-date-outside-period",
                index,
                detail: `line ${index} postedDate ${line.postedDate} falls outside statement period ${input.periodStart}..${input.periodEnd}`,
            });
        }
    });

    const sumCents = input.lines.reduce((sum, l) => sum + l.amountCents, 0);
    const expectedClosingCents = input.openingCents + sumCents;
    if (expectedClosingCents !== input.closingCents) {
        failures.push({
            reason: "balance-mismatch",
            detail: `openingCents ${input.openingCents} + sum(lines) ${sumCents} = ${expectedClosingCents}, statement says closingCents ${input.closingCents}`,
        });
    }

    return failures;
}

// ── Cross-source reconciliation ──────────────────────────────────────────

export interface ReconcileObservation {
    id: string;
    account: string;
    /** YYYY-MM-DD */
    postedDate: string;
    amountCents: number;
    /** normalizePayee(rawDescriptor) — computed by the caller, never "" trusted as an identity (see below). */
    normalizedPayee: string;
    checkNumber: string | null;
    bankLineId: string | null;
    /**
     * The QBO transaction id (`BankLineObservation.sourceLineId`) on a
     * QBO_REGISTER row. NOT part of the match key and never compared for
     * equality — its only job is to be the deterministic tiebreaker when an
     * equal-cardinality group is paired by sorted order below.
     */
    qbTxnId?: string | null;
    /** The verbatim descriptor. Read ONLY by the cross-source tier (`reconcileCrossSource`); absent means that tier has no card evidence for this row. */
    rawDescriptor?: string | null;
}

export interface ReconcileBankLine {
    id: string;
    account: string;
    /** YYYY-MM-DD */
    postedDate: string;
    amountCents: number;
    normalizedPayee: string;
    checkNumber: string | null;
    /** As on ReconcileObservation: cross-source evidence only, never part of the exact key. */
    rawDescriptor?: string | null;
    /** BankLine.sourceOfRecord. The cross-source tier links only to "STATEMENT" lines; absent reads as not one. */
    sourceOfRecord?: string;
}

export interface ReconcileLink {
    observationId: string;
    bankLineId: string;
}

/** A shared match key (account+date+amount+payee+check#) with more than one observation and/or more than one candidate BankLine — no pairing within it can be inferred, so every member stays unmatched. Surfaced explicitly rather than silently dropped. */
export interface ReconcileAmbiguousGroup {
    account: string;
    postedDate: string;
    amountCents: number;
    normalizedPayee: string;
    checkNumber: string | null;
    observationIds: string[];
    bankLineIds: string[];
}

/**
 * A group that WAS ambiguous by cardinality alone and was resolved by sorted
 * order, recorded so the decision is auditable rather than invisible.
 *
 * `basis` is a single literal today. It is written down anyway: a link that a
 * rule inferred and a link that a unique match proved are not the same claim,
 * and a log line saying which is the only way anybody can tell them apart later.
 */
export interface ReconcilePairedGroup extends ReconcileAmbiguousGroup {
    basis: "paired-by-order";
    pairs: ReconcileLink[];
}

export interface ReconcileResult {
    links: ReconcileLink[];
    ambiguous: ReconcileAmbiguousGroup[];
    /** Equal-cardinality groups paired deterministically; their pairs are also in `links`. */
    pairedByOrder: ReconcilePairedGroup[];
}

/**
 * How far back a reconciliation scan may look.
 *
 * THE SAME 60-DAY BOUNDARY the mint pass, the deep sweep and the missing-receipt
 * chaser already use. An unbounded scan is what let ONE unresolvable duplicate
 * group anywhere in history block the pull's freshness stamp — and therefore
 * every owner's morning cards — for good. Sixty days is wide enough that a
 * statement arriving weeks after the QBO row still links, and narrow enough that
 * a group nobody has resolved eventually stops being this run's problem and
 * becomes a reported backlog instead.
 */
export const RECONCILE_LOOKBACK_DAYS = 60;

/**
 * The oldest postedDate a reconciliation scan may read: the earlier of the pull
 * window's own start and `RECONCILE_LOOKBACK_DAYS` before `now`.
 *
 * The window's start is included because a deep sweep legitimately reaches
 * further back than the fixed lookback, and a scan narrower than the rows the
 * run just ingested would leave its own observations unlinkable.
 */
export function reconcileScanSince(windowStartYmd: string | null, now: Date): string {
    const floor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    floor.setUTCDate(floor.getUTCDate() - RECONCILE_LOOKBACK_DAYS);
    const lookback = floor.toISOString().slice(0, 10);
    if (!windowStartYmd) return lookback;
    return windowStartYmd < lookback ? windowStartYmd : lookback;
}

/**
 * THE payee half of a bank-line identity.
 *
 * `memo` is the BANK FEED's own descriptor — the text the card network sent,
 * "LOWES #02516 POS DEB C#8516". A statement line has it as its descriptor; a
 * QBO register row has it in the GL memo cell. `name` is QuickBooks' cleaned-up
 * counterparty ("Lowes"), which is a fallback, not an equal.
 *
 * Preferring the memo is what makes the two sources agree: QBO's `name` is
 * normalized by Intuit and a statement's is not, so keying off `name` produced
 * two identities for one transaction. Earlier versions also appended the
 * TRANSACTION TYPE to the QBO side ("... Expense"), which no statement ever
 * carries — every comparison missed, so nothing reconciled, nothing adopted,
 * and minting produced twins. The type is not identity and never appears here.
 */
/**
 * QuickBooks transaction-type words an OLDER version of the register pull
 * appended to the payee ("LOWES #02516 Expense").
 *
 * The pull stopped doing that, but rows stored while it did are still in the
 * table — and if the canonical payee sees them differently from the same
 * transaction re-read today, every one of them reads as a RESTATEMENT and the
 * nightly pull 409s forever on data that never changed. Stripping the suffix is
 * symmetric (both sides run this function), so it costs nothing on current-
 * format rows and buys compatibility with the old ones.
 *
 * Longest-first, so "SALES TAX PAYMENT" is not eaten as "PAYMENT".
 */
const LEGACY_QBO_TYPE_SUFFIX =
    /\s+(?:SALES TAX PAYMENT|CREDIT CARD (?:CREDIT|EXPENSE|PURCHASE|REFUND)|BILL PAYMENT|JOURNAL ENTRY|REFUND RECEIPT|VENDOR CREDIT|CASH PURCHASE|EXPENDITURE|DEPOSIT|TRANSFER|PURCHASE|PAYMENT|EXPENSE|REFUND|CREDIT|CHECK|BILL)$/;

export function bankLineIdentityPayee(row: { memo?: string | null; name?: string | null }): string {
    const source = (row.memo ?? "").trim() || (row.name ?? "").trim();
    return normalizePayee(source).replace(LEGACY_QBO_TYPE_SUFFIX, "").trim();
}

/**
 * THE identity of a bank transaction: account + posted date + signed amount +
 * normalized payee + check number.
 *
 * One function, used by the ingest, reconcile, minting and adoption paths.
 * Before this there were three spellings of "the same transaction" and they
 * disagreed — a line could adopt in one place and stay unreconciled in another.
 *
 * JSON-encoded rather than delimiter-joined, for the same reason
 * `versionedHash()` is: a payee containing the delimiter must never collide
 * with a different field split across it.
 *
 * An EMPTY payee is not an identity (see normalizePayee) — callers must refuse
 * to match on it rather than grouping every anonymous line together.
 */
export function bankLineIdentity(row: {
    account: string;
    postedDate: string;
    amountCents: number;
    checkNumber: string | null;
    normalizedPayee: string;
}): string {
    return JSON.stringify([row.account, row.postedDate, row.amountCents, row.normalizedPayee, row.checkNumber]);
}

const reconcileKey = bankLineIdentity;

/**
 * Links not-yet-reconciled observations (bankLineId === null — in practice
 * always QBO_REGISTER, since STATEMENT observations get their canonical
 * BankLine at ingest time) to a canonical BankLine by an EXACT
 * account+postedDate+amountCents+normalizedPayee match, and — when either
 * side carries one — an exact checkNumber match too (a check-numbered
 * observation and a check-numbered candidate with DIFFERENT numbers can
 * never be the same transaction, even if everything else lines up).
 * Amount+date alone is zero confidence (see the Chevron/Cash App
 * wrong-match lesson in docs/RECEIPT-AUTOMATION-PHASES.md) — two
 * transactions for different payees on the same account/day for the same
 * amount now sort into different match keys entirely and are never
 * cross-matched. An empty normalizedPayee ("" — the EXCEPTION case; see
 * normalizePayee()) is never treated as a valid identity on either side, so
 * it can never match anything here either.
 *
 * A group links outright when the pairing is UNAMBIGUOUS: exactly one unlinked
 * observation and exactly one candidate BankLine share the key. Any group
 * with more than one on either side (Codex round-3, defect 1 — e.g. 1
 * observation + 2 identical candidates, or an N:N group) previously linked
 * arbitrarily by input order via `ids.shift()`; that guess is gone.
 *
 * EQUAL CARDINALITY IS THE ONE CASE THAT IS NOT A GUESS, and refusing it was
 * itself a defect (Codex PR #443 gate round 33, finding 2). Two legitimate
 * identical purchases — same account, same day, same amount, same payee, same
 * check number — arriving statement-first produce a permanent 2×2 group. Left
 * ambiguous, it blocked the nightly pull's freshness stamp forever, which held
 * back every owner's chase cards indefinitely: one duplicate charge switching
 * the whole feature off.
 *
 * When both sides carry the SAME NUMBER of members, every field the identity is
 * made of is identical across all of them by construction — that is what sharing
 * the key means — so the choice is between bijections over two sets of
 * indistinguishable elements. Any bijection asserts the same facts about dates,
 * amounts, payees and check numbers; only the id-to-id assignment differs.
 * Pairing them in sorted order (`postedDate, qbTxnId` against
 * `postedDate, id` — the statement line's date and id) is therefore
 * deterministic rather than arbitrary: the same input always produces the same
 * pairing, so a re-run never re-shuffles the links. It is recorded in
 * `pairedByOrder` with `basis: "paired-by-order"` precisely because it is an
 * inference and not a proof.
 *
 * UNEQUAL cardinality stays ambiguous and untouched. There the assignment is a
 * real choice — some member on the larger side must go unlinked, and nothing in
 * the data says which — so it remains a human's call, reported and never
 * guessed.
 *
 * This is the EXACT tier. QuickBooks reformats the bank's descriptor, so its
 * rows almost never share a payee key with the statement; `reconcileCrossSource`
 * below is the second tier that pairs those by corroborating evidence instead.
 */
export function reconcileObservations(
    observations: ReconcileObservation[],
    bankLines: ReconcileBankLine[],
): ReconcileResult {
    const bankLinesByKey = new Map<string, ReconcileBankLine[]>();
    for (const line of bankLines) {
        if (line.normalizedPayee === "") continue;
        const key = reconcileKey(line);
        const group = bankLinesByKey.get(key);
        if (group) group.push(line);
        else bankLinesByKey.set(key, [line]);
    }

    const observationsByKey = new Map<string, ReconcileObservation[]>();
    for (const obs of observations) {
        if (obs.bankLineId !== null) continue;
        if (obs.normalizedPayee === "") continue;
        const key = reconcileKey(obs);
        const group = observationsByKey.get(key);
        if (group) group.push(obs);
        else observationsByKey.set(key, [obs]);
    }

    const links: ReconcileLink[] = [];
    const ambiguous: ReconcileAmbiguousGroup[] = [];
    const pairedByOrder: ReconcilePairedGroup[] = [];

    for (const [key, groupObservations] of observationsByKey) {
        const groupLines = bankLinesByKey.get(key);
        if (!groupLines || groupLines.length === 0) continue; // no candidates at all — nothing to report, nothing to match
        if (groupObservations.length === 1 && groupLines.length === 1) {
            links.push({ observationId: groupObservations[0].id, bankLineId: groupLines[0].id });
            continue;
        }
        const [account, postedDate, amountCents, normalizedPayee, checkNumber] = JSON.parse(key) as [string, string, number, string, string | null];
        if (groupObservations.length !== groupLines.length) {
            ambiguous.push({
                account, postedDate, amountCents, normalizedPayee, checkNumber,
                observationIds: groupObservations.map(o => o.id),
                bankLineIds: groupLines.map(l => l.id),
            });
            continue;
        }
        const sortedObservations = [...groupObservations].sort(compareObservationsForPairing);
        const sortedLines = [...groupLines].sort(compareBankLinesForPairing);
        const pairs = sortedObservations.map((observation, index) => ({
            observationId: observation.id,
            bankLineId: sortedLines[index].id,
        }));
        links.push(...pairs);
        pairedByOrder.push({
            account, postedDate, amountCents, normalizedPayee, checkNumber,
            observationIds: sortedObservations.map(o => o.id),
            bankLineIds: sortedLines.map(l => l.id),
            basis: "paired-by-order",
            pairs,
        });
    }

    return { links, ambiguous, pairedByOrder };
}

/**
 * The observation half of the order pairing. `postedDate` is constant inside a
 * group (it is part of the key) and is compared first anyway, so the rule reads
 * the same as it is documented and survives any future change to the key.
 * `id` is the final tiebreaker for rows carrying no qbTxnId, so the sort is
 * total and the pairing can never depend on input order.
 */
function compareObservationsForPairing(a: ReconcileObservation, b: ReconcileObservation): number {
    if (a.postedDate !== b.postedDate) return a.postedDate < b.postedDate ? -1 : 1;
    const left = a.qbTxnId ?? "";
    const right = b.qbTxnId ?? "";
    if (left !== right) return left < right ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The statement half: the line's own date, then its id. */
function compareBankLinesForPairing(a: ReconcileBankLine, b: ReconcileBankLine): number {
    if (a.postedDate !== b.postedDate) return a.postedDate < b.postedDate ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// ── Cross-source tier (QuickBooks register ↔ statement) ─────────────────────

/**
 * WHY A SECOND TIER EXISTS. QuickBooks does not store the bank's descriptor; it
 * stores a reformatted copy. One card swipe reads
 *
 *   statement  "MISCELLANEOUS DEBIT AMAZON MKTPL*5P8CX1MR2 Amzn.com/bill WA C#6098 DBT CRD 2331 10/23/26 62841368"
 *   QuickBooks "AMAZON MKTPL*5P8CX1MR2Amzn.combill WA C#6098DBT CRD XXXX XXXXXX XXXX1368-MISCELLANEOUS DEBIT"
 *
 * (fields glued, the rail type moved to the end, time/date/auth masked), so the
 * two normalized payees never agree and the exact key linked 0 of 942 QBO
 * observations in production. Rewriting `normalizePayee` to collapse both shapes
 * would change every stored key and the links already made from them, so this
 * tier leaves the key alone and is tried ONLY where the exact key failed.
 *
 * It never compares payee text. A pair qualifies on same account + same
 * postedDate + same amountCents AND one corroborator both formats preserve:
 *   - equal check numbers, or
 *   - equal card-authorization tails (the last 4 of the statement's auth number
 *     is exactly what QuickBooks leaves unmasked, "XXXX1368"), with the card
 *     itself (C#dddd) agreeing whenever both sides name one;
 * and only when that pairing is UNIQUE on both sides. Anything else stays
 * unlinked and is reported, never guessed. Text likeness is not a corroborator.
 */
export interface CrossSourceEvidence {
    checkNumber: string | null;
    /** Last 4 characters of the card-rail authorization number, read from either format. */
    authTail: string | null;
    /** The card's own last 4, from "C#dddd". */
    cardTail: string | null;
}

/**
 * Statement shape: "DBT CRD 2331 10/23/26 62841368", "POS DEB 1036 10/08/26 00489392 VANCOUVER".
 * The rail markers are normalizePayee's own cut markers. Exactly eight
 * characters, never a mask.
 */
const STATEMENT_CARD_AUTH = /(?:POS DEB|POS CRE|DBT CRD|INT FEE)\s+\d{4}\s+\d{1,2}\/\d{1,2}\/\d{2,4}\s+(?!X{4})([0-9A-Z]{8})(?![0-9A-Z])/;
/**
 * QuickBooks shape, masked ("DBT CRD XXXX XXXXXX XXXX1368-…") or, when the auth
 * number has letters the mask does not touch, verbatim and glued to the next
 * field ("POS DEB 0821 101326 00S6YIPSSEATTLE"). A fully masked token
 * ("XXXXXXXX"), a masked one with more than four digits ("XXXX12345") or a
 * verbatim one longer than eight ("123456789") is no evidence at all and
 * yields no tail. (A glued field is letters, which is why "followed by a
 * digit" is the overlong test.)
 */
const QBO_CARD_AUTH = /(?:POS DEB|POS CRE|DBT CRD|INT FEE)\s*(?:X{4}|\d{4})\s+(?:X{6}|\d{6})\s+(?:X{4}(\d{4})(?!\d)|(?!X{4})([0-9A-Z]{8})(?!\d))/;
/** `(?!\d)`, not `\b`: QuickBooks glues the next field on ("C#6098DBT"), which `\b` refuses. Same rule as resolveReceiptOwner. */
const CARD_TAIL = /\bC#\s*(\d{4})(?!\d)/;

/** Which source a descriptor came from. Each side is parsed ONLY with its own format. */
export type CrossSourceSide = "QBO" | "STATEMENT";

/**
 * BY SOURCE, never by guessing the shape: the QuickBooks pattern reads only a
 * QuickBooks observation and the statement pattern only a statement line, so
 * two statement-shaped descriptors (or two QuickBooks-shaped ones) can never
 * corroborate each other.
 */
export function crossSourceEvidence(
    row: { rawDescriptor?: string | null; checkNumber: string | null },
    side: CrossSourceSide,
): CrossSourceEvidence {
    const raw = (row.rawDescriptor ?? "").toUpperCase();
    const match = (side === "QBO" ? QBO_CARD_AUTH : STATEMENT_CARD_AUTH).exec(raw);
    const token = match?.[1] ?? match?.[2] ?? null;
    return {
        checkNumber: row.checkNumber?.trim() || null,
        authTail: token ? token.slice(-4) : null,
        cardTail: CARD_TAIL.exec(raw)?.[1] ?? null,
    };
}

/** Positive proof two rows are one transaction, given they already share account, date and amount. */
export function crossSourceCorroborates(a: CrossSourceEvidence, b: CrossSourceEvidence): boolean {
    if (a.checkNumber !== null && b.checkNumber !== null) return a.checkNumber === b.checkNumber;
    if (a.cardTail !== null && b.cardTail !== null && a.cardTail !== b.cardTail) return false;
    return a.authTail !== null && a.authTail === b.authTail;
}

/** Positive proof two rows are DIFFERENT transactions: a field both sides carry disagrees. */
export function crossSourceContradicts(a: CrossSourceEvidence, b: CrossSourceEvidence): boolean {
    const differ = (x: string | null, y: string | null) => x !== null && y !== null && x !== y;
    return differ(a.checkNumber, b.checkNumber) || differ(a.authTail, b.authTail) || differ(a.cardTail, b.cardTail);
}

export interface CrossSourceRow {
    id: string;
    account: string;
    /** YYYY-MM-DD */
    postedDate: string;
    amountCents: number;
    normalizedPayee: string;
    rawDescriptor?: string | null;
    checkNumber: string | null;
}

/**
 * The one cross-source rule for a single pair: `qbo` is the QuickBooks row,
 * `statement` the statement line. Re-applied by the reconcile guard to the rows
 * as they are at write time.
 *
 * Accepted residual: if each source holds only ONE of two same-card, same-day,
 * same-amount purchases whose auth numbers share their last 4, those two pair.
 */
export function isCrossSourceMatch(qbo: CrossSourceRow, statement: CrossSourceRow): boolean {
    if (qbo.normalizedPayee === "" || statement.normalizedPayee === "") return false;
    if (qbo.account !== statement.account || qbo.postedDate !== statement.postedDate || qbo.amountCents !== statement.amountCents) return false;
    return crossSourceCorroborates(crossSourceEvidence(qbo, "QBO"), crossSourceEvidence(statement, "STATEMENT"));
}

export type CrossSourceBasis = "check-number" | "card-auth";

/** Rows that corroborated something but not one-to-one: left unlinked, reported. Not a reconcile `ambiguous` group and must never gate the pull's freshness stamp. */
export interface CrossSourceUnresolved {
    account: string;
    postedDate: string;
    amountCents: number;
    leftIds: string[];
    rightIds: string[];
}

/**
 * Pairs rows across the two sources by the cross-source rule. `left` is ALWAYS
 * the QuickBooks side and `right` ALWAYS the statement side; each is parsed
 * with its own format. Within one account+date+amount slot, a left row and a
 * right row pair only when each is the OTHER's only corroborated candidate; a
 * row with two corroborated candidates (or a candidate claimed twice) pairs
 * with nothing. Deterministic: slots and rows are visited in sorted order, so
 * input order never matters.
 */
export function pairCrossSource<L extends CrossSourceRow, R extends CrossSourceRow>(
    left: readonly L[],
    right: readonly R[],
): { pairs: Array<{ left: L; right: R; evidence: CrossSourceBasis }>; unresolved: CrossSourceUnresolved[] } {
    const slotOf = (row: CrossSourceRow) => JSON.stringify([row.account, row.postedDate, row.amountCents]);
    const bySlot = <T extends CrossSourceRow>(rows: readonly T[]) => {
        const map = new Map<string, T[]>();
        for (const row of rows) {
            if (row.normalizedPayee === "") continue;
            const group = map.get(slotOf(row));
            if (group) group.push(row);
            else map.set(slotOf(row), [row]);
        }
        return map;
    };
    const byId = (a: CrossSourceRow, b: CrossSourceRow) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const leftBySlot = bySlot(left);
    const rightBySlot = bySlot(right);

    const pairs: Array<{ left: L; right: R; evidence: CrossSourceBasis }> = [];
    const unresolved: CrossSourceUnresolved[] = [];
    for (const slot of [...leftBySlot.keys()].sort()) {
        const rights = [...(rightBySlot.get(slot) ?? [])].sort(byId);
        if (rights.length === 0) continue;
        const lefts = [...(leftBySlot.get(slot) ?? [])].sort(byId);
        const rightEvidence = new Map(rights.map(r => [r.id, crossSourceEvidence(r, "STATEMENT")]));
        const candidates = new Map<string, R[]>();
        const claimants = new Map<string, L[]>();
        for (const l of lefts) {
            const evidence = crossSourceEvidence(l, "QBO");
            const hits = rights.filter(r => crossSourceCorroborates(evidence, rightEvidence.get(r.id)!));
            candidates.set(l.id, hits);
            for (const r of hits) claimants.set(r.id, [...(claimants.get(r.id) ?? []), l]);
        }
        const leftover = { leftIds: [] as string[], rightIds: new Set<string>() };
        for (const l of lefts) {
            const hits = candidates.get(l.id) ?? [];
            if (hits.length === 0) continue;
            if (hits.length === 1 && claimants.get(hits[0].id)?.length === 1) {
                const both = crossSourceEvidence(l, "QBO").checkNumber !== null && rightEvidence.get(hits[0].id)!.checkNumber !== null;
                pairs.push({ left: l, right: hits[0], evidence: both ? "check-number" : "card-auth" });
                continue;
            }
            leftover.leftIds.push(l.id);
            for (const r of hits) leftover.rightIds.add(r.id);
        }
        if (leftover.leftIds.length > 0) {
            const [account, postedDate, amountCents] = JSON.parse(slot) as [string, string, number];
            unresolved.push({ account, postedDate, amountCents, leftIds: leftover.leftIds, rightIds: [...leftover.rightIds].sort() });
        }
    }
    return { pairs, unresolved };
}

/** A tier-2 link. `basis` is what tells the persistence guard to re-verify THIS rule rather than the exact key. */
export interface CrossSourceLink extends ReconcileLink {
    basis: "cross-source";
    evidence: CrossSourceBasis;
}

/**
 * Reconcile's second tier, run over what `reconcileObservations` left behind.
 *
 * Every row the exact tier touched — linked, paired by order, or reported
 * ambiguous — is out of scope here: exact-key ambiguity is a human's call and
 * is not something a corroborator gets to settle quietly. Unresolved rows here
 * are reported separately from `ambiguous`, because they are not an unsettled
 * register (the freshness stamp's question); they are the ordinary residue of
 * rails that carry no corroborator at all (ACH, payroll, deposits).
 *
 * Candidates are STATEMENT-sourced lines only (fail closed when the source is
 * not given). Observations whose qbTxnId is in `excludeQbTxnIds` — the
 * restatement conflict store, the same exclusion the mint uses — are skipped:
 * linking one blocks its reviewed repair path (bank-source-refresh refuses a
 * linked observation).
 */
export function reconcileCrossSource(
    observations: ReconcileObservation[],
    bankLines: ReconcileBankLine[],
    exact: ReconcileResult,
    excludeQbTxnIds: ReadonlySet<string> = new Set(),
): { links: CrossSourceLink[]; unresolved: CrossSourceUnresolved[] } {
    const settledObservations = new Set(exact.links.map(l => l.observationId));
    const settledLines = new Set(exact.links.map(l => l.bankLineId));
    for (const group of exact.ambiguous) {
        for (const id of group.observationIds) settledObservations.add(id);
        for (const id of group.bankLineIds) settledLines.add(id);
    }
    const { pairs, unresolved } = pairCrossSource(
        observations.filter(o => o.bankLineId === null && !settledObservations.has(o.id) && !(o.qbTxnId && excludeQbTxnIds.has(o.qbTxnId))),
        bankLines.filter(l => !settledLines.has(l.id) && l.sourceOfRecord === "STATEMENT"),
    );
    return {
        links: pairs.map(p => ({ observationId: p.left.id, bankLineId: p.right.id, basis: "cross-source", evidence: p.evidence })),
        unresolved,
    };
}

// ── Refund sign validation ───────────────────────────────────────────────

export interface RefundSignCheckLine {
    amountCents: number;
}

export type RefundSignCheckResult = { ok: true } | { ok: false; reason: string };

/**
 * Application-layer mirror of the `refund_event_signs_trigger` DB trigger
 * (scripts/apply-bank-ledger.mjs): a RefundEvent pairs a debit (the
 * original charge leaving the account, negative amountCents) with a credit
 * (the refund itself landing back in the account, positive amountCents).
 * Any future code path that creates or updates a RefundEvent must call this
 * BEFORE writing, so a swapped pairing surfaces as a normal validation
 * error rather than a raised Postgres exception from the trigger — the
 * trigger is the backstop of last resort, not the primary UX.
 */
export function validateRefundEventSigns(
    original: RefundSignCheckLine | null,
    refund: RefundSignCheckLine | null,
): RefundSignCheckResult {
    if (original && original.amountCents >= 0) {
        return { ok: false, reason: "originalBankLineId must reference a debit BankLine (amountCents < 0)" };
    }
    if (refund && refund.amountCents <= 0) {
        return { ok: false, reason: "refundBankLineId must reference a credit BankLine (amountCents > 0)" };
    }
    return { ok: true };
}
