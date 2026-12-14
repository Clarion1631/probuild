/**
 * approveContract and markContractViewed are reachable without a session (the
 * emailed contract link carries only `?token=`), and Server Action arguments
 * arrive as arbitrary JSON. Before this guard, an object token such as
 * {"not":null} went straight into `prisma.contract.findFirst({ where: { OR:
 * [{ accessToken }] } })` as a Prisma filter and matched any contract; an
 * object contractId widened the later updateMany the same way. Only strings
 * may reach the ownership query.
 *
 * Loads the REAL src/lib/actions with Prisma and the portal session faked at
 * require() time, the same harness as tests/estimate-delete-receipt-guard.test.ts
 * (no mock.module: CI is Node 20).
 */

import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";

process.env.NEXTAUTH_SECRET ??= "test-secret";
process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test";

let findFirstArgs: any[] = [];
let writes: string[] = [];

const fakePrisma: any = {
    contract: {
        findFirst: async (args: any) => { findFirstArgs.push(args); return null; },
        updateMany: async () => { writes.push("contract.updateMany"); return { count: 0 }; },
        update: async () => { writes.push("contract.update"); return {}; },
    },
    $transaction: async () => { writes.push("$transaction"); },
};

let approveContract: (...args: any[]) => Promise<unknown>;
let markContractViewed: (...args: any[]) => Promise<unknown>;

before(async () => {
    const originalRequire = Module.prototype.require;
    let hit = false;
    (Module.prototype as unknown as { require: (id: string) => unknown }).require = function (
        this: NodeModule,
        id: string,
    ) {
        if (id === "@/lib/prisma" || id === "./prisma") { hit = true; return { prisma: fakePrisma }; }
        if (id === "./portal-auth" || id === "@/lib/portal-auth") return { resolveSessionClientId: async () => null };
        if (id === "next/cache") return { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: any) => fn };
        if (id === "next/server") return { after: (fn: any) => fn() };
        if (id === "next-auth") return { getServerSession: async () => null };
        if (id === "next-auth/next") return { getServerSession: async () => null };
        if (id === "next/headers") return { headers: () => new Map(), cookies: () => ({ get: () => undefined }) };
        // eslint-disable-next-line prefer-rest-params
        return originalRequire.apply(this, arguments as unknown as [string]);
    } as typeof Module.prototype.require;

    let mod: any;
    try {
        mod = await import("../src/lib/actions");
    } finally {
        Module.prototype.require = originalRequire;
    }
    if (typeof mod.approveContract !== "function" || !hit) {
        throw new Error(`contract-action-arg-types: mocks did not apply (require patch ${hit ? "WAS" : "was NOT"} hit)`);
    }
    approveContract = mod.approveContract;
    markContractViewed = mod.markContractViewed;
});

beforeEach(() => {
    findFirstArgs = [];
    writes = [];
});

const OBJECT_TOKENS: unknown[] = [{ not: null }, { contains: "" }, ["x"], 1];

test("approveContract never turns a non-string token into a Prisma filter", async () => {
    for (const token of OBJECT_TOKENS) {
        await assert.rejects(
            approveContract("contract-1", "Mallory", "ua", undefined, token),
            /Contract not found/,
            JSON.stringify(token),
        );
    }
    assert.equal(findFirstArgs.length, 0, "no ownership query may run on an object token alone");
    assert.deepEqual(writes, []);
});

test("approveContract refuses a non-string contract id before any query", async () => {
    await assert.rejects(approveContract({ not: "" }, "Mallory", "ua", undefined, "real-token"), /Contract not found/);
    assert.equal(findFirstArgs.length, 0);
    assert.deepEqual(writes, []);
});

test("approveContract still queries a string token as an exact match", async () => {
    await assert.rejects(approveContract("contract-1", "Kim", "ua", undefined, "tok-123"), /Contract not found/);
    assert.equal(findFirstArgs.length, 1);
    assert.deepEqual(findFirstArgs[0].where, { id: "contract-1", OR: [{ accessToken: "tok-123" }] });
});

test("markContractViewed ignores non-string tokens and contract ids", async () => {
    for (const token of OBJECT_TOKENS) {
        await markContractViewed("contract-1", token);
    }
    await markContractViewed({ not: "" }, "real-token");
    assert.equal(findFirstArgs.length, 0);
    assert.deepEqual(writes, []);

    await markContractViewed("contract-1", "tok-123");
    assert.equal(findFirstArgs.length, 1);
    assert.deepEqual(findFirstArgs[0].where, { id: "contract-1", OR: [{ accessToken: "tok-123" }] });
});
