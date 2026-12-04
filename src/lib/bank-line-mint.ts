/**
 * Minting canonical BankLines from QBO register observations, and adopting
 * those lines when the statement finally arrives.
 *
 * THE DECISION THIS IMPLEMENTS (Justin, decision 3): a QuickBooks POSTED
 * register row is good enough to chase against. Before this, a canonical
 * `BankLine` was minted ONLY from a STATEMENT observation, so nothing existed
 * to chase until the statement import ran — a 3-day receipt chase was
 * in practice a 30-day one. QBO register rows now mint their own canonical line.
 *
 * AND WHAT THAT IS NOT (Codex PR #443 gate round 37, finding 1). The source is
 * the QuickBooks GENERAL LEDGER report — what QuickBooks has posted to the
 * account — NOT the WTB bank feed. A charge the bank has cleared that
 * QuickBooks has not posted (still pending in the feed, excluded, or never
 * matched) produces no register row, therefore no observation, therefore
 * nothing here can mint it. Those lines reach the ledger only when the
 * statement import runs, and that import is still the source of record for
 * them: this narrows the gap from "everything waits for the statement" to
 * "unposted feed lines wait for the statement", and it does not close it.
 * `newestStatementPostedDate` in pipeline-health is scoped to STATEMENT lines
 * for exactly this reason — a healthy pull must not be able to make a stale
 * statement import look current.
 *
 * WHAT THAT COSTS, AND HOW IT IS PAID. The old rule bought one thing: exactly
 * one canonical line per real transaction. Mint from two sources and you can
 * get two lines for one transaction — the dual-identity problem the Phase 2
 * spec's risk 1 flagged. So minting is paired with ADOPTION: when the statement
 * observation arrives and matches an existing QBO-minted line exactly, the
 * ingest attaches to that line and flips `sourceOfRecord` to STATEMENT rather
 * than minting a second one. The two orders (QBO first, statement first) must
 * converge on one line, and re-running either must change nothing.
 *
 * Both functions here are PURE. The caller supplies rows and `now`; the caller
 * does the writes.
 *
 * CARDINALITY, NOT PRESENCE. An identity key is not unique: this business
 * genuinely buys the same thing from the same merchant twice on the same day.
 * So "does a line with this key exist?" is the wrong question and produced the
 * wrong answer — two same-key QBO transactions minted ONE line and the second
 * charge silently vanished from the ledger. The question is "are there more
 * UNLINKED canonical lines with this key than observations already claiming
 * them?", and the planners below count rather than test membership.
 *
 * CONCURRENCY. Planning reads the world and then writes to it, so two runs can
 * both plan against the same gap and both mint. Both write paths — the nightly
 * mint and the statement ingest — take
 * `pg_advisory_xact_lock(hashtext('bank-line-identity'))` and PLAN INSIDE that
 * transaction, so identity decisions are serialized against each other. The
 * lock is transaction-scoped (pgbouncer forbids session locks) and is held only
 * across the planning read plus its writes.
 *
 * WHAT IS STILL NOT HANDLED, stated plainly rather than left to be discovered:
 *   - A QuickBooks RESTATEMENT after minting. If QBO edits the amount or date
 *     of a row we already minted a line from, the observation conflicts (409)
 *     but the minted BankLine keeps the old figures, and `amountCents` is
 *     immutable by trigger. A human resolves it; nothing here rewrites a
 *     canonical line.
 *   - A QBO row that is later DELETED in QuickBooks leaves its minted line
 *     behind. It stays visible as sourceOfRecord="QBO" with no statement
 *     backing, which is the honest state, but nothing reaps it.
 *   - SPLIT postings that QBO reports as one row and the bank as two (or the
 *     reverse) will not adopt — the identities differ — so the statement mints
 *     its own line and the QBO one lingers.
 * All three are why BANK_LINE_MINT_FROM_QBO defaults OFF and why the statement
 * remains the source that gets to say how many transactions there were.
 *
 * MATCH IDENTITY is deliberately the SAME TWO TIERS reconcile uses, so a line
 * that adoption considers "the same transaction" is the same one reconcile
 * would link. Two different identity rules over one ledger is how you get a
 * line that adopts here and stays unreconciled there.
 *   1. The exact key (`bankLineIdentity`): account + postedDate + amountCents +
 *      normalizedPayee, plus checkNumber agreement.
 *   2. Only where that fails, the cross-source rule (`pairCrossSource` in
 *      bank-ledger): same account + date + amount AND an equal check number or
 *      card-authorization tail, unique on both sides. QuickBooks reformats the
 *      bank's descriptor, so without this tier the two sources almost never
 *      shared a key, and a prod dry run minted a twin for every
 *      statement-covered observation.
 * An empty normalizedPayee is NOT an identity (bank-ledger's rule) and never
 * mints and never adopts.
 *
 * WHAT NEITHER TIER CAN PROVE IS HELD, NOT MINTED. ACH, payroll and QuickBooks
 * Payments rows carry no corroborator and are sometimes posted a day or three
 * apart from the statement. A QBO observation with an unclaimed statement line
 * of the same amount within POSSIBLE_TWIN_DAYS, and nothing that says they
 * differ, does not mint: it is counted as `possibleTwin` for a human or a later
 * rule. Adoption reports the mirror case. And `floor` keeps a first enabled run
 * from reaching back into history the statement imports already own.
 */
import {
    bankLineIdentity,
    bankLineIdentityPayee,
    crossSourceContradicts,
    crossSourceEvidence,
    isCrossSourceMatch,
    isValidCalendarDate,
    pairCrossSource,
} from "./bank-ledger";
import { isClearedForMint } from "./register-types";

/**
 * How old a QBO row must be before it may mint. QuickBooks shows pending and
 * recently-posted rows that can still be edited or removed; minting one
 * immediately would create a canonical line for a transaction that may never
 * settle. Two days is the same "let it settle" instinct as the matcher's
 * three-day grace, one notch tighter because minting is reversible only by a
 * human.
 *
 * AGE IS A DELAY, NOT EVIDENCE. On its own this rule minted every unlinked
 * observation once it was two days old, which is how a manually entered or
 * still-uncleared check became "bank truth" and started a receipt chase for
 * money that had never left the account (Codex PR #443, three rounds running).
 * The age gate now runs ALONGSIDE `isClearedForMint`: waiting is what stops a
 * row that is about to change, and QuickBooks' own clearance answer is what
 * says the money moved. Neither replaces the other.
 */
export const QBO_MINT_MIN_AGE_DAYS = 2;

/**
 * The advisory-lock key both write paths take. ONE string, exported, because
 * two paths locking on two spellings of the same intent is the same as not
 * locking at all.
 */
export const BANK_LINE_IDENTITY_LOCK = "bank-line-identity";

/**
 * How far apart (calendar days) a QBO row and a statement line of the same
 * amount may sit and still be the same transaction. Three covers what the prod
 * snapshot showed: QuickBooks Payments deposits and fees a day or two before
 * the bank's ACH, and payroll splits posted on the run date rather than the
 * debit date.
 */
export const POSSIBLE_TWIN_DAYS = 3;

/** The env var naming the oldest postedDate the QBO mint may mint. Unset = no floor. */
export const BANK_LINE_MINT_FLOOR_ENV = "BANK_LINE_MINT_FLOOR";

/**
 * Parse the mint floor. ONLY an unset variable is "no floor" (the behavior
 * before this setting existed). Any PRESENT value that is not a real
 * YYYY-MM-DD, blank and whitespace included, is refused, never read as "no
 * floor": a typo must not silently let the first enabled run mint back into
 * statement-covered history.
 */
export function parseMintFloor(raw: string | undefined): { ok: true; floor: string | null } | { ok: false; raw: string } {
    if (raw === undefined) return { ok: true, floor: null };
    const value = raw.trim();
    return isValidCalendarDate(value) ? { ok: true, floor: value } : { ok: false, raw };
}

export interface MintCandidateObservation {
    id: string;
    account: string;
    /** YYYY-MM-DD. */
    postedDate: string;
    amountCents: number;
    rawDescriptor: string;
    normalizedPayee: string;
    checkNumber: string | null;
    /**
     * QuickBooks' own bank-clearance answer, as stored on the observation.
     * NULL on rows written before the column existed — which reads as "never
     * asked" and, like "Uncleared" and "Unknown", never mints.
     */
    clearedStatus: string | null;
    /** Non-null means it is already linked to a canonical line. */
    bankLineId: string | null;
    /** The QuickBooks transaction id. Used ONLY to order same-identity observations deterministically. */
    qbTxnId?: string | null;
}

export interface ExistingBankLine {
    id: string;
    /** Used ONLY to order same-identity candidates deterministically. */
    qbTxnId?: string | null;
    account: string;
    postedDate: string;
    amountCents: number;
    normalizedPayee: string;
    checkNumber: string | null;
    sourceOfRecord: string;
    /** The verbatim descriptor, read ONLY for cross-source evidence. Absent means no card evidence. */
    rawDescriptor?: string | null;
}

export interface MintOptions {
    /** YYYY-MM-DD (see parseMintFloor). Observations dated before it never mint. Absent or null: no floor. */
    floor?: string | null;
}

export interface MintPlan {
    /** Observations that should mint a new canonical line, and link to it. */
    mint: MintCandidateObservation[];
    /** Every `possibleTwin` hold, with the statement lines it might duplicate, so a human can resolve it. */
    possibleTwins: Array<{ observationId: string; bankLineIds: string[] }>;
    /** Why the rest were left alone — counts only, for the cron's summary. */
    skipped: {
        alreadyLinked: number;
        tooRecent: number;
        /**
         * QuickBooks does not say this row has cleared the bank — it is
         * uncleared, unclassified (a manually entered journal), or was never
         * asked about. It stays an observation: visible in the register, never
         * a canonical line, and therefore never a receipt chase.
         */
        notCleared: number;
        /** Dated before the configured mint floor: history the statement imports already own. */
        belowFloor: number;
        emptyPayee: number;
        statementLineExists: number;
        /** A free line IS this transaction under the cross-source rule; reconcile links it, minting would be the twin. */
        crossSourceLineExists: number;
        /**
         * HELD. Nothing proves a line exists for this transaction and nothing
         * proves one does not: an unclaimed statement line of the same amount
         * sits within POSSIBLE_TWIN_DAYS and no check number, auth tail or card
         * disagrees (or a line the cross-source rule says IS this transaction
         * was claimed by another observation). See `possibleTwins`.
         */
        possibleTwin: number;
        duplicateWithinBatch: number;
    };
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

function dayNumber(ymd: string): number | null {
    if (!YMD.test(ymd)) return null;
    const t = Date.parse(`${ymd}T00:00:00Z`);
    if (!Number.isFinite(t)) return null;
    if (new Date(t).toISOString().slice(0, 10) !== ymd) return null; // "2026-02-30"
    return Math.round(t / 86_400_000);
}

/**
 * The identity key, JSON-encoded rather than delimiter-joined for the same
 * reason `reconcileKey` is: a payee containing the delimiter must never
 * collide with a different field split across it.
 */
export const bankLineIdentityKey = bankLineIdentity;

/** Re-exported so callers derive the payee the same way the key does. */
export { bankLineIdentityPayee };

/**
 * Which unlinked QBO observations should mint a canonical line.
 *
 * A candidate must be unlinked, at least `QBO_MINT_MIN_AGE_DAYS` calendar days
 * old, CLEARED AT THE BANK ACCORDING TO QUICKBOOKS, carry a real payee
 * identity, and have NO existing line on the same identity — of either source.
 *
 * The clearance test is POSITIVE (`isClearedForMint`), so every absence of
 * evidence — uncleared, unclassified, never asked, a probe that failed — lands
 * on the side that does not mint. That is the whole point: a canonical BankLine
 * is a claim that money left the account, and a chase built on a manually
 * entered check that never cleared costs somebody a morning hunting a receipt
 * for a transaction the bank never saw. "Of either source" is load-bearing: an existing
 * QBO-minted line means a previous run already did this (so a re-run mints
 * nothing, which is the idempotency promise), and an existing STATEMENT line
 * means the statement beat us to it and reconcile will link the observation to
 * it instead.
 *
 * Two observations sharing one identity inside a single batch mint ONCE. The
 * second is reported as a duplicate rather than minting a twin, because the
 * whole point of this module is that one transaction has one canonical line.
 *
 * ORDER: every observation goes through the exact key first; the cross-source
 * tier then runs over the WHOLE remainder at once (so uniqueness is judged
 * against everything still unclaimed, not against whatever was visited first);
 * only what neither tier placed is tested for a possible twin, and only what
 * survives that mints.
 */
export function planQboMint(
    observations: readonly MintCandidateObservation[],
    existingLines: readonly ExistingBankLine[],
    now: Date,
    options: MintOptions = {},
): MintPlan {
    const plan: MintPlan = {
        mint: [],
        possibleTwins: [],
        skipped: {
            alreadyLinked: 0, tooRecent: 0, notCleared: 0, belowFloor: 0, emptyPayee: 0,
            statementLineExists: 0, crossSourceLineExists: 0, possibleTwin: 0, duplicateWithinBatch: 0,
        },
    };
    const todayDay = dayNumber(now.toISOString().slice(0, 10));
    const floor = options.floor ?? null;

    // CLAIMS ARE BY LINE ID. A linked observation claims the line it points at,
    // not "some line with my key". This used to subtract linked observations by
    // KEY, which only worked while an observation and its line always shared
    // one; a cross-source link pairs two different keys, and counting by key
    // would leave the claimed line looking free (telling a later observation it
    // is covered when reconcile can never link it) while docking a free one.
    const linkedClaims = new Set<string>();
    for (const obs of observations) if (obs.bankLineId !== null) linkedClaims.add(obs.bankLineId);
    const claimed = new Set(linkedClaims);

    // COUNTS, not membership. Two identical charges on one day are two real
    // transactions; testing "does a line with this key exist" made the second
    // one disappear. `free` holds, per identity, the canonical lines still
    // unclaimed by an observation, in a fixed order.
    const free = new Map<string, ExistingBankLine[]>();
    for (const line of [...existingLines].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
        if (line.normalizedPayee === "" || claimed.has(line.id)) continue;
        const key = bankLineIdentityKey(line);
        const group = free.get(key);
        if (group) group.push(line);
        else free.set(key, [line]);
    }

    const eligible: MintCandidateObservation[] = [];
    for (const obs of observations) {
        if (obs.bankLineId !== null) { plan.skipped.alreadyLinked++; continue; }
        if (obs.normalizedPayee === "") { plan.skipped.emptyPayee++; continue; }

        const day = dayNumber(obs.postedDate);
        if (day === null || todayDay === null || todayDay - day < QBO_MINT_MIN_AGE_DAYS) {
            plan.skipped.tooRecent++;
            continue;
        }

        // BEFORE the identity accounting, exactly like `tooRecent`. An
        // uncleared observation must not consume one of the available canonical
        // lines below: it is not a claim on a line, it is a row that has not
        // earned one yet, and decrementing here would make a genuinely
        // unaccounted-for cleared charge look already covered.
        if (!isClearedForMint(obs.clearedStatus)) {
            plan.skipped.notCleared++;
            continue;
        }

        // Same place, same reason: history before the floor is the statement
        // imports' to account for, and a row that may not mint claims nothing.
        if (floor !== null && obs.postedDate < floor) {
            plan.skipped.belowFloor++;
            continue;
        }
        eligible.push(obs);
    }

    // Tier 1, PER IDENTITY, so input order cannot decide who gets a line, in two
    // passes over the observations in qbTxnId order (exactly as adoption
    // orders): first every line a free statement line's evidence ties to one
    // of them is RESERVED for that observation; only then do the rest take
    // whatever lines are left. A fallback claim must never take a line whose
    // own observation is still waiting for it. A canonical line for the
    // transaction already exists and is free; reconcile links it, and minting
    // here would be the twin.
    const byKey = new Map<string, MintCandidateObservation[]>();
    for (const obs of eligible) {
        const key = bankLineIdentityKey(obs);
        const group = byKey.get(key);
        if (group) group.push(obs);
        else byKey.set(key, [obs]);
    }
    const unplaced = new Set<string>();
    for (const [key, group] of byKey) {
        const lines = free.get(key) ?? [];
        const ordered = [...group].sort(compareByTxnId);
        const placed = new Set<string>();
        for (const obs of ordered) {
            const own = lines.findIndex(line => line.sourceOfRecord === "STATEMENT" && isCrossSourceMatch(obs, line));
            if (own < 0) continue;
            claimed.add(lines.splice(own, 1)[0].id);
            placed.add(obs.id);
            plan.skipped.statementLineExists++;
        }
        for (const obs of ordered) {
            if (placed.has(obs.id)) continue;
            if (lines.length === 0) { unplaced.add(obs.id); continue; }
            claimed.add(lines.shift()!.id);
            plan.skipped.statementLineExists++;
        }
    }
    const deferred = eligible.filter(obs => unplaced.has(obs.id));

    // Tier 2, over the whole remainder at once, statement lines only.
    const statementLines = existingLines.filter(line => line.sourceOfRecord === "STATEMENT");
    const { pairs } = pairCrossSource(deferred, statementLines.filter(line => !claimed.has(line.id)));
    const paired = new Set<string>();
    for (const pair of pairs) {
        claimed.add(pair.right.id);
        paired.add(pair.left.id);
        plan.skipped.crossSourceLineExists++;
    }

    for (const obs of deferred) {
        if (paired.has(obs.id)) continue;
        // Never beside a statement line the cross-source rule says IS this
        // transaction, whoever claimed it; never beside a free statement line
        // that might be. A check number or auth tail that positively DISAGREES
        // exempts a line from the second test (`isPossibleTwin`): that is proof
        // of two transactions, and holding on it would stop a real second
        // charge from ever getting its line.
        const twins = statementLines.filter(line =>
            isCrossSourceMatch(obs, line) || (!claimed.has(line.id) && isPossibleTwin(obs, line)));
        if (twins.length > 0) {
            plan.skipped.possibleTwin++;
            plan.possibleTwins.push({ observationId: obs.id, bankLineIds: twins.map(line => line.id).sort() });
            continue;
        }
        // Nothing in the ledger accounts for this transaction yet. Two same-key
        // QBO observations therefore mint TWO lines, which is the point.
        plan.mint.push(obs);
    }

    // Telemetry only, and it must be TRUE: how many of the minted rows share an
    // identity with another minted row in the same batch. Previously this
    // counter existed and never incremented, which is worse than not having it.
    const mintedByKey = new Map<string, number>();
    for (const obs of plan.mint) {
        const key = bankLineIdentityKey(obs);
        const seen = mintedByKey.get(key) ?? 0;
        if (seen > 0) plan.skipped.duplicateWithinBatch++;
        mintedByKey.set(key, seen + 1);
    }

    return plan;
}

/** qbTxnId order, falling back to the row id: the deterministic tiebreak adoption already uses. */
function compareByTxnId(a: { id: string; qbTxnId?: string | null }, b: { id: string; qbTxnId?: string | null }): number {
    const oa = a.qbTxnId ?? a.id;
    const ob = b.qbTxnId ?? b.id;
    return oa < ob ? -1 : oa > ob ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

type TwinRow = { account: string; postedDate: string; amountCents: number; rawDescriptor?: string | null; checkNumber: string | null };

/**
 * Could this QuickBooks row and this statement line be one transaction that
 * neither tier can prove? Same account, same amount, posted within
 * POSSIBLE_TWIN_DAYS, and no check number, auth tail or card that disagrees.
 * Deliberately loose: it only ever HOLDS a mint or REPORTS a pair, it never
 * links anything.
 */
function isPossibleTwin(qbo: TwinRow, statement: TwinRow): boolean {
    if (qbo.account !== statement.account || qbo.amountCents !== statement.amountCents) return false;
    const dayA = dayNumber(qbo.postedDate);
    const dayB = dayNumber(statement.postedDate);
    if (dayA === null || dayB === null || Math.abs(dayA - dayB) > POSSIBLE_TWIN_DAYS) return false;
    return !crossSourceContradicts(crossSourceEvidence(qbo, "QBO"), crossSourceEvidence(statement, "STATEMENT"));
}

// ── Statement adoption ───────────────────────────────────────────────────────

export interface StatementLineForAdoption {
    /** The line's durable in-statement position. */
    sequence: number;
    postedDate: string;
    amountCents: number;
    normalizedPayee: string;
    checkNumber: string | null;
    /** The verbatim descriptor, read ONLY for cross-source evidence. */
    rawDescriptor?: string | null;
}

export interface AdoptionPlan {
    /** sequence -> the QBO-minted BankLine id this statement line adopts. */
    adopt: Map<number, string>;
    /** Sequences that mint a fresh canonical line, as they always did. */
    mint: number[];
    /**
     * Identities where the statement reported MORE lines than QBO did, so some
     * of them had no line to adopt and minted. Reported for visibility, not as
     * a failure — see the pairing rule in planStatementAdoption.
     */
    ambiguous: string[];
    /**
     * Lines that still mint while an unadopted QBO line of the same amount sits
     * within POSSIBLE_TWIN_DAYS and nothing says they differ. Minting is still
     * right (the statement says how many there were); the QBO line is the
     * likely twin, reported so a human can retire it.
     */
    possibleTwins: Array<{ sequence: number; bankLineIds: string[] }>;
}

/**
 * Decide, for one incoming statement, which lines adopt an existing QBO-minted
 * canonical line and which mint a fresh one.
 *
 * Only `sourceOfRecord === "QBO"` lines are adoptable. A STATEMENT line is
 * already the real thing; adopting one would silently merge two genuinely
 * distinct transactions that happen to share an identity (the same-amount,
 * same-day, same-payee case a statement legitimately can contain twice), and
 * the statement is the source that gets to say how many there were.
 *
 * That is also why ambiguity mints: two identical statement lines against one
 * adoptable QBO line means QBO under-reported, so exactly one of them should
 * adopt and there is no basis to say which. Minting both is wrong in a
 * recoverable way (a stale QBO line remains, visible); adopting arbitrarily is
 * wrong in a way nobody can see.
 *
 * Lines the exact key cannot adopt then get the cross-source rule, the same
 * one reconcile and the mint use, over every unadopted QBO line at once.
 */
export function planStatementAdoption(
    statementLines: readonly StatementLineForAdoption[],
    adoptableLines: readonly ExistingBankLine[],
    account: string,
): AdoptionPlan {
    const plan: AdoptionPlan = { adopt: new Map(), mint: [], ambiguous: [], possibleTwins: [] };

    // Candidates per identity, in a DETERMINISTIC order. Previously an N:N
    // group refused to pair at all and minted a third line — which left the
    // QBO line orphaned AND created the duplicate the whole feature exists to
    // prevent. Two same-key statement lines against two same-key QBO lines are
    // two transactions matched by two records; the only real question is which
    // pairs with which, and for identical rows that question has no observable
    // answer. So pair by sorted qbTxnId (falling back to the line id, which is
    // equally stable) — the SAME pairing every time, on every replay.
    const candidatesByKey = new Map<string, string[]>();
    for (const line of adoptableLines) {
        if (line.sourceOfRecord !== "QBO") continue;
        if (line.normalizedPayee === "") continue;
        const key = bankLineIdentityKey(line);
        const ids = candidatesByKey.get(key);
        if (ids) ids.push(line.id);
        else candidatesByKey.set(key, [line.id]);
    }
    for (const [key, ids] of candidatesByKey) {
        const order = new Map(adoptableLines.map(line => [line.id, line.qbTxnId ?? line.id]));
        candidatesByKey.set(key, [...ids].sort((a, b) => {
            const oa = order.get(a) ?? a;
            const ob = order.get(b) ?? b;
            return oa < ob ? -1 : oa > ob ? 1 : a < b ? -1 : a > b ? 1 : 0;
        }));
    }

    const linesByKey = new Map<string, number[]>();
    for (const line of statementLines) {
        if (line.normalizedPayee === "") { plan.mint.push(line.sequence); continue; }
        const key = bankLineIdentityKey({ ...line, account });
        const seqs = linesByKey.get(key);
        if (seqs) seqs.push(line.sequence);
        else linesByKey.set(key, [line.sequence]);
    }

    // Identities where the two sides' counts differed: on EITHER side, the
    // leftovers of such a group are the exact tier's unresolved call.
    const ambiguousKeys = new Set<string>();
    for (const [key, sequences] of linesByKey) {
        const candidates = candidatesByKey.get(key) ?? [];
        // Statement order is the statement's own sequence — already stable.
        const ordered = [...sequences].sort((a, b) => a - b);
        for (let i = 0; i < ordered.length; i++) {
            if (i < candidates.length) plan.adopt.set(ordered[i], candidates[i]);
            else plan.mint.push(ordered[i]);
        }
        // The statement saw more of this transaction than QBO did. The extras
        // mint (the statement is the source that says how many there were);
        // surfaced so a human can see QBO under-reported.
        if (ordered.length > candidates.length && candidates.length > 0) plan.ambiguous.push(key);
        if (candidates.length > 0 && ordered.length !== candidates.length) ambiguousKeys.add(key);
    }

    // Tier 2. Statement rows carry no id of their own here, so the sequence
    // stands in for one. Rows of an identity the exact tier left ambiguous stay
    // out ON BOTH SIDES, as in reconcileCrossSource: that is a human's call, not
    // something a corroborator settles quietly. QuickBooks rows go on the LEFT,
    // statement rows on the right: each is parsed with its own format.
    const adopted = new Set(plan.adopt.values());
    const unadopted = adoptableLines.filter(line => line.sourceOfRecord === "QBO" && !adopted.has(line.id)
        && !(line.normalizedPayee !== "" && ambiguousKeys.has(bankLineIdentityKey(line))));
    const minting = statementLines
        .filter(line => !plan.adopt.has(line.sequence) && line.normalizedPayee !== ""
            && !ambiguousKeys.has(bankLineIdentityKey({ ...line, account })))
        .map(line => ({ ...line, id: String(line.sequence), account }));
    for (const pair of pairCrossSource(unadopted, minting).pairs) {
        plan.adopt.set(pair.right.sequence, pair.left.id);
        adopted.add(pair.left.id);
    }
    plan.mint = plan.mint.filter(sequence => !plan.adopt.has(sequence));

    for (const line of minting) {
        if (plan.adopt.has(line.sequence)) continue;
        const twins = unadopted.filter(qbo => !adopted.has(qbo.id) && isPossibleTwin(qbo, line));
        if (twins.length > 0) plan.possibleTwins.push({ sequence: line.sequence, bankLineIds: twins.map(qbo => qbo.id).sort() });
    }

    plan.mint.sort((a, b) => a - b);
    return plan;
}
