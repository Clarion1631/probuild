/**
 * THE one place to repoint the bank account mapping (see docs/BANK-ACCOUNT-REPOINT.md).
 *
 *  - ACTIVE account: the ledger label new pulls/ingests are written under, plus the
 *    QuickBooks account whose register the pull fetches.
 *  - KNOWN accounts: every ledger label that counts as "one of ours" when code checks
 *    historical lines. Old lines keep their old label forever, so the old label stays here.
 *
 * Defaults are today's values, so behavior is unchanged when no env var is set. Bad env
 * input (blank, wrong shape) falls back to the default instead of throwing.
 */

export const DEFAULT_BANK_ACCOUNT_LABEL = "WTB-0723";
export const DEFAULT_QBO_BANK_ACCOUNT_ID = "154";

const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const QBO_ID_RE = /^[0-9]{1,20}$/;

function clean(value: string | undefined, re: RegExp): string | null {
    const trimmed = value?.trim();
    return trimmed && re.test(trimmed) ? trimmed : null;
}

export interface ActiveBankAccount {
    /** Ledger label stamped on new BankLine / observation / image rows. */
    label: string;
    /** QuickBooks Account.Id whose register the pull fetches. */
    qboAccountId: string;
}

/**
 * Env: BANK_ACTIVE_ACCOUNT_LABEL, BANK_ACTIVE_QBO_ACCOUNT_ID. The QBO id falls back to the
 * existing QBO_RECEIPT_BANK_ACCOUNT_ID (the receipt push's bank account) so a deployment
 * that already sets that one keeps its current register.
 */
export function activeBankAccount(env: NodeJS.ProcessEnv = process.env): ActiveBankAccount {
    return {
        label: clean(env.BANK_ACTIVE_ACCOUNT_LABEL, LABEL_RE) ?? DEFAULT_BANK_ACCOUNT_LABEL,
        qboAccountId:
            clean(env.BANK_ACTIVE_QBO_ACCOUNT_ID, QBO_ID_RE) ??
            clean(env.QBO_RECEIPT_BANK_ACCOUNT_ID, QBO_ID_RE) ??
            DEFAULT_QBO_BANK_ACCOUNT_ID,
    };
}

/**
 * A repointed label must come with its own QuickBooks id. Without this, a new label with a
 * missing or mistyped BANK_ACTIVE_QBO_ACCOUNT_ID would fall back to the OLD register and
 * stamp its rows with the NEW label. Returns the reason, or null when the mapping is usable.
 */
export function activeBankAccountMappingError(env: NodeJS.ProcessEnv = process.env): string | null {
    const label = activeBankAccount(env).label;
    if (label === DEFAULT_BANK_ACCOUNT_LABEL) return null;
    return clean(env.BANK_ACTIVE_QBO_ACCOUNT_ID, QBO_ID_RE)
        ? null
        : `BANK_ACTIVE_ACCOUNT_LABEL is ${label} but BANK_ACTIVE_QBO_ACCOUNT_ID is missing or not a QuickBooks id`;
}

/** Env: BANK_KNOWN_ACCOUNT_LABELS (comma separated). The active label is always included. */
export function knownBankAccounts(env: NodeJS.ProcessEnv = process.env): string[] {
    const listed = (env.BANK_KNOWN_ACCOUNT_LABELS ?? "")
        .split(",")
        .map(part => clean(part, LABEL_RE))
        .filter((label): label is string => label !== null);
    const labels = listed.length > 0 ? listed : [DEFAULT_BANK_ACCOUNT_LABEL];
    const active = activeBankAccount(env).label;
    return [...new Set(labels.includes(active) ? labels : [...labels, active])];
}

export function isKnownBankAccount(account: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
    return typeof account === "string" && knownBankAccounts(env).includes(account);
}
