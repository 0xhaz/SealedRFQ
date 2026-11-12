/**
 * An anonymous clarification is not anonymous. This test proves it.
 *
 * **Read this before "fixing" a red test here.** The assertions below describe the behaviour of
 * the code as it stands, not the behaviour anyone wants. They exist so that the leak written up as
 * PII-1 in `docs/pii-sweep-report.md` cannot be forgotten, and so that whoever closes it finds out
 * from a failing test rather than from a supplier.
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
 * Why this is a test and not a patch. Dropping the signature for anonymous entries costs the
 * property the existing suite asserts in "hides an anonymous asker from readers but still records
 * the signature" — that a reader can satisfy themselves a real wallet asked. Keeping both
 * properties needs something neither branch has today (a ring signature, a server attestation that
 * some bound wallet asked, or a commitment opened only to the buyer). Choosing between them is a
 * design decision, so the sweep reports it instead of picking.
 *
 * **When PII-1 is closed, invert this file**: assert that an anonymous entry carries no material
 * from which its author can be recovered, and delete the characterisation assertions.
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

function seedRfq() {
  db.insert(schema.rfqs)
    .values({
      id: 1,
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

describe("an anonymous clarification is not anonymous (PII-1)", () => {
  it("hands a reader everything needed to recover the asker's address", async () => {
    seedRfq();
    const ts = now();
    const body = "Does the warranty cover parts?";
    const signature = await supplier.signMessage({
      message: clarificationMessage({ rfqId: 1, parentId: null, body, ts }),
    });

    const entry = await svc.add({ rfqId: 1, parentId: null, body, ts, signature, anonymous: true });

    // What the service intends to withhold.
    expect(entry.author).toBeNull();

    // What it hands over anyway: the signature, beside every field of its own preimage.
    expect(entry.signature).toBe(signature);
    expect(entry.body).toBe(body);
    expect(entry.ts).toBe(ts);
    expect(entry.rfqId).toBe(1);
    expect(entry.parentId).toBeNull();

    // So the withholding achieves nothing.
    const recovered = await unmaskFromPublicThread(entry);
    expect(recovered.toLowerCase()).toBe(supplier.address.toLowerCase());
  });

  it("leaks through the public thread read, not just the write's return value", async () => {
    // `GET /rfqs/:id/clarifications` is the ungated route a stranger calls, and it goes through
    // the same `present()`. Asserted separately so a fix applied to only one path still fails.
    const anonymous = svc.thread(1).filter((e: { author: string | null }) => e.author === null);
    expect(anonymous.length).toBeGreaterThan(0);

    for (const entry of anonymous) {
      const recovered = await unmaskFromPublicThread(entry);
      expect(recovered.toLowerCase()).toBe(supplier.address.toLowerCase());
    }
  });
});
