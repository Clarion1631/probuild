-- Row Level Security on the bank image tables, matching BankLine and
-- BankLineObservation: ENABLE (not FORCE), no policies. The app reads these
-- through Prisma as the table owner, which bypasses RLS; this only closes the
-- PostgREST/anon path. Idempotent: ENABLE on an already-enabled table is a no-op.
ALTER TABLE "BankImage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "BankImageMatch" ENABLE ROW LEVEL SECURITY;
