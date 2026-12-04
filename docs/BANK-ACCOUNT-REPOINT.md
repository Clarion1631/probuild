# Repointing the bank account (handoff day)

Today everything runs on label `WTB-0723` and QuickBooks account id `154`.
All of it is set in one module, `src/lib/bank-accounts.ts`, from env vars.
With no env vars set, behavior is exactly as before.

## Steps
1. In QuickBooks, find the new bank feed's Account Id (Chart of accounts, the id is in the URL).
2. In Vercel production env, set:
   - `BANK_ACTIVE_ACCOUNT_LABEL` = new ledger label (letters, digits, `-`, `_`; for example `WTB-1234`)
   - `BANK_ACTIVE_QBO_ACCOUNT_ID` = the new QuickBooks Account Id
   - `QBO_RECEIPT_BANK_ACCOUNT_ID` = the same new Account Id (the receipt push pays from this account)
   - Guard: with a new label and no valid `BANK_ACTIVE_QBO_ACCOUNT_ID`, the pull stops with an error and writes nothing.
   - `BANK_KNOWN_ACCOUNT_LABELS` = `WTB-0723,WTB-1234` (old and new; the active label is always included)
3. Redeploy. Env changes only apply to new builds.
4. Load the new account's statement or CSV with `--account WTB-1234` (the scripts still default to `WTB-0723`).

## What happens to old lines
Nothing. Old `WTB-0723` lines, observations and images keep their label forever.
New pulls and image ingests are written under the new label and read the new QuickBooks register.
Old lines stay valid for the receipt checks because the old label is in the known list.

## Check after the first pull
- The cron `bank-register-pull` result shows the new account label and no errors.
- New rows appear with the new label and none are written under `WTB-0723` after the switch.
- The bank-ledger status route answers for the new label (`account=WTB-1234`).
- Automation page register shows the new account's transactions.

## Not repointed on purpose
One-off diagnostics and reviewed-packet files pinned to specific old lines still say `WTB-0723`
(`bank-image-1027-repair`, `receipt-component-diagnostic`, `receipt-evidence-diagnostic-query`,
`receipt-reviewed-*-facts`). They describe historical records and should keep doing so.
