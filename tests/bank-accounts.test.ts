import assert from "node:assert/strict";
import test from "node:test";
import { activeBankAccount, activeBankAccountMappingError, isKnownBankAccount, knownBankAccounts } from "../src/lib/bank-accounts";

const env = (vars: Record<string, string>) => vars as NodeJS.ProcessEnv;

test("unset env keeps today's account and QuickBooks id", () => {
    assert.deepEqual(activeBankAccount(env({})), { label: "WTB-0723", qboAccountId: "154" });
    assert.deepEqual(knownBankAccounts(env({})), ["WTB-0723"]);
});

test("active account reads env, trimmed; QBO id falls back to the receipt-push var", () => {
    assert.deepEqual(
        activeBankAccount(env({ BANK_ACTIVE_ACCOUNT_LABEL: " WTB-9999 ", BANK_ACTIVE_QBO_ACCOUNT_ID: " 321 " })),
        { label: "WTB-9999", qboAccountId: "321" },
    );
    assert.equal(activeBankAccount(env({ QBO_RECEIPT_BANK_ACCOUNT_ID: "200" })).qboAccountId, "200");
    assert.equal(activeBankAccount(env({ BANK_ACTIVE_QBO_ACCOUNT_ID: "321", QBO_RECEIPT_BANK_ACCOUNT_ID: "200" })).qboAccountId, "321");
});

test("garbage env falls back to defaults", () => {
    const a = activeBankAccount(env({ BANK_ACTIVE_ACCOUNT_LABEL: "  ", BANK_ACTIVE_QBO_ACCOUNT_ID: "abc", QBO_RECEIPT_BANK_ACCOUNT_ID: "1 or 1=1" }));
    assert.deepEqual(a, { label: "WTB-0723", qboAccountId: "154" });
    assert.equal(activeBankAccount(env({ BANK_ACTIVE_ACCOUNT_LABEL: "bad label!" })).label, "WTB-0723");
    assert.deepEqual(knownBankAccounts(env({ BANK_KNOWN_ACCOUNT_LABELS: " , ,!!" })), ["WTB-0723"]);
});

test("known list parses, dedupes, and always includes the active label", () => {
    assert.deepEqual(knownBankAccounts(env({ BANK_KNOWN_ACCOUNT_LABELS: "WTB-0723, WTB-9999,WTB-0723" })), ["WTB-0723", "WTB-9999"]);
    const repointed = env({ BANK_ACTIVE_ACCOUNT_LABEL: "WTB-9999" });
    assert.deepEqual(knownBankAccounts(repointed), ["WTB-0723", "WTB-9999"]);
    assert.equal(isKnownBankAccount("WTB-9999", repointed), true);
    assert.equal(isKnownBankAccount("WTB-0723", repointed), true);
    assert.equal(isKnownBankAccount("OTHER", repointed), false);
    assert.equal(isKnownBankAccount(undefined, repointed), false);
});

test("a repointed label without its own QuickBooks id is a mapping error", () => {
    assert.equal(activeBankAccountMappingError(env({})), null);
    assert.equal(activeBankAccountMappingError(env({ QBO_RECEIPT_BANK_ACCOUNT_ID: "200" })), null);
    assert.equal(activeBankAccountMappingError(env({ BANK_ACTIVE_ACCOUNT_LABEL: "WTB-9999", BANK_ACTIVE_QBO_ACCOUNT_ID: "321" })), null);
    assert.match(activeBankAccountMappingError(env({ BANK_ACTIVE_ACCOUNT_LABEL: "WTB-9999" })) ?? "", /BANK_ACTIVE_QBO_ACCOUNT_ID/);
    assert.match(activeBankAccountMappingError(env({ BANK_ACTIVE_ACCOUNT_LABEL: "WTB-9999", BANK_ACTIVE_QBO_ACCOUNT_ID: "x1", QBO_RECEIPT_BANK_ACCOUNT_ID: "154" })) ?? "", /missing/);
});
