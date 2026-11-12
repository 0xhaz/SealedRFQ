/**
 * An anonymous clarification is anonymous. This test holds the line.
 *
 * PII-1 in `docs/pii-sweep-report.md` recorded this as an open leak; it is closed, and these
 * assertions are what keep it closed. A red test here means an anonymous asker is recoverable
 * again, which a supplier would find out before we did.
 *
 * The mechanism. `ClarificationsService.present()` nulls `author` when the asker chose anonymity,
 * and returns `signature` regardless — along with `rfqId`, `parentId`, `body` and `ts`, which are
 * every field `clarificationMessage()` puts into the signed preimage. So a reader rebuilds the
 * message from the entry it was handed, recovers the address from the signature beside it, and has
 * the asker. One function call, no guessing, and `clarificationMessage` is exported from both the
 * agent and `apps/web/lib/agent.ts`, so the recovery code already ships to the browser.
 * `GET /rfqs/:id/clarifications` has no `TokenGuard`, so the reader can be anybody.
 *
 * Why it matters here specifically. This repository argues at length that asking a question can
 * reveal strategy — the service's own header says so — and the qualification statement proves
 * jurisdiction by set membership rather than by revealing a country on the grounds that "in a thin
 * market, revealing where a losing bidder is established can identify them". A tender's question
 * list that names everyone who looked at it gives away more than the country would.
 *
 * What the fix costs, kept here because it is the reason this was not obvious. For an anonymous
 * entry a reader can no longer satisfy themselves that a real wallet asked, and takes the server's
 * word for it. That is the price of anonymity rather than a weakening: a message that can be
 * attributed is not anonymous, and the service previously claimed both. Recovering the verifiable
 * half needs something this does not have — a ring signature, a server attestation that some bound
 * wallet asked, or a commitment opened only to the buyer.
 *
 * The signature is still stored, so an operator can attribute an abusive entry; withholding is a
 * publication rule, not amnesia.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = `file:${join(mkdtempSync(join(tmpdir(), "clar-anon-")), "test.db")}`;

// Anvil's first two development keys: public, worthless, and deterministic. Nothing from
// `.env.testnet` belongs in a fixture, compromised or not.
const buyer = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);
const supplier = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);

// biome-ignore lint/suspicious/noExplicitAny: imported after DATABASE_URL is set
let svc: any;
// biome-ignore lint/suspicious/noExplicitAny: same
let db: any;
// biome-ignore lint/suspicious/noExplicitAny: same
let schema: any;
// biome-ignore lint/suspicious/noExplicitAny: same
let clarificationMessage: any;
// biome-ignore lint/suspicious/noExplicitAny: same
let recoverMessageAddress: any;

const now = () => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  ({ db, schema } = await import("../src/db/index.js"));
  const m = await import("../src/modules/clarifications/clarifications.service.js");
  clarificationMessage = m.clarificationMessage;
  svc = new m.ClarificationsService();
  ({ recoverMessageAddress } = await import("viem"));
});

/**
 * A tender id of this file's own.
 *
 * `clarifications.test.ts` seeds rfq 1 with the same two accounts, and these files can end up on
 * one SQLite database: each sets DATABASE_URL at module scope, so whichever imports the db module
 * first decides it for both. With `onConflictDoNothing`, the second file's seed is then silently
 * discarded and its rfq keeps the other file's buyer — which flips `isBuyer` and forces
 * `anonymous` to false, so the assertions here failed for a reason that had nothing to do with
 * anonymity. A distinct id makes this file independent of what else ran.
 */
const RFQ = 4201;

function seedRfq() {
  db.insert(schema.rfqs)
    .values({
      id: RFQ,
      buyer: buyer.address,
      category: "SOFTWARE",
      budget: "3000000",
      depositAmount: "250000",
      buyerStake: "150000",
      rubricHash: "0xr",
      bidDeadline: now() + 3600,
      revealDeadline: now() + 7200,
      awardDeadline: now() + 10800,
      createdTx: "0xtx",
      createdBlock: 1,
    })
    .onConflictDoNothing()
    .run();
}

/** Exactly what a reader of the public thread has: one entry, and nothing else. */
async function unmaskFromPublicThread(entry: {
  rfqId: number;
  parentId: number | null;
  body: string;
  ts: number;
  signature: `0x${string}`;
}): Promise<string> {
  return recoverMessageAddress({
    message: clarificationMessage({
      rfqId: entry.rfqId,
      parentId: entry.parentId,
      body: entry.body,
      ts: entry.ts,
    }),
    signature: entry.signature,
  });
}

describe("an anonymous clarification is anonymous (PII-1, closed)", () => {
  it("withholds the signature, so there is nothing to recover an address from", async () => {
    seedRfq();
    const ts = now();
    const body = "Does the warranty cover parts?";
    const signature = await supplier.signMessage({
      message: clarificationMessage({ rfqId: RFQ, parentId: null, body, ts }),
    });

    const entry = await svc.add({
      rfqId: RFQ,
      parentId: null,
      body,
      ts,
      signature,
      anonymous: true,
    });

    expect(entry.author).toBeNull();
    // The whole fix: author and signature are withheld together. Either one alone is cosmetic,
    // because the preimage is built from the fields that remain.
    expect(entry.signature).toBeNull();

    // The question itself is still published — hiding it would defeat the point of the thread.
    expect(entry.body).toBe(body);
    expect(entry.ts).toBe(ts);
    // And the role survives, so a reader still tells a supplier's question from the buyer's answer.
    expect(entry.role).toBe("supplier");
  });

  it("keeps the signature for an attributed entry, which loses nothing by publishing it", async () => {
    const ts = now();
    const body = "Is the delivery window negotiable?";
    const signature = await supplier.signMessage({
      message: clarificationMessage({ rfqId: RFQ, parentId: null, body, ts }),
    });

    const entry = await svc.add({
      rfqId: RFQ,
      parentId: null,
      body,
      ts,
      signature,
      anonymous: false,
    });

    expect(entry.author?.toLowerCase()).toBe(supplier.address.toLowerCase());
    expect(entry.signature).toBe(signature);
    // Still independently verifiable: a reader recovers the author rather than believing us.
    const recovered = await unmaskFromPublicThread(entry);
    expect(recovered.toLowerCase()).toBe(supplier.address.toLowerCase());
  });

  it("holds on the public thread read, not just the write's return value", async () => {
    // `GET /rfqs/:id/clarifications` is the ungated route a stranger calls, and it goes through the
    // same `present()`. Asserted separately so a fix applied to only one path still fails.
    const anonymous = svc.thread(RFQ).filter((e: { author: string | null }) => e.author === null);
    expect(anonymous.length).toBeGreaterThan(0);
    for (const entry of anonymous) {
      expect(entry.signature).toBeNull();
    }
  });

  it("still stores the signature, so an abusive entry can be attributed by the operator", async () => {
    // Withholding is a publication rule, not amnesia. The row keeps what it always kept.
    const rows = db.select().from(schema.clarifications).all();
    const anon = rows.filter((r: { anonymous: boolean }) => r.anonymous);
    expect(anon.length).toBeGreaterThan(0);
    for (const r of anon) expect(r.signature).toMatch(/^0x/);
  });
});
