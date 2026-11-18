import { describe, expect, it } from "vitest";
import type { SavedBid } from "../lib/bidStore";
import { RECEIPT_KEEP_SAY, bidReceipt } from "../lib/v2/bidReceipt";
import { readRevealFile } from "../lib/v2/bidReveal";

/**
 * The receipt, which is the reveal file.
 *
 * ONE DOWNLOAD AND NOT TWO: a supplier asked to keep two files keeps neither, and of the two the
 * reveal file is the one whose loss costs the deposit. So the receipt is built by adding fields
 * BESIDE the reveal file's, and the test that matters most in here is not one of the four the brief
 * named — it is the one that feeds a receipt back through `readRevealFile`. A nested bid would
 * break the reveal for every file written after this change, at reveal time, with the deposit on
 * it, and nothing else in this suite would notice.
 *
 * WHAT IS NOT PROVEN HERE. Nothing in this file touches a database, a chain or a browser. It proves
 * the artifact's shape and its stability; it does not prove that a file written by a real browser
 * was ever read back by a real reveal.
 */

const bid = (over: Partial<SavedBid> = {}): SavedBid => ({
  chainId: 5042002,
  rfqId: 7,
  bidder: "0x00000000000000000000000000000000000000b1",
  price: "12500000",
  deliverySeconds: 1_209_600,
  proposalHash: `0x${"cd".repeat(32)}`,
  salt: `0x${"11".repeat(32)}`,
  derivedBy: "0x00000000000000000000000000000000000000c2",
  saltSource: "signature",
  commitHash: `0x${"22".repeat(32)}`,
  savedAt: 1_763_500_000_000,
  ...over,
});

const REGISTRY = `0x${"ab".repeat(20)}` as const;
const ROOT = `0x${"33".repeat(32)}` as const;
const TERMS = `0x${"44".repeat(32)}` as const;

const receipt = (over: Partial<SavedBid> = {}) =>
  bidReceipt({ bid: bid(over), registry: REGISTRY, manifestRoot: ROOT, termsHash: TERMS });

describe("the receipt a sealed bid is downloaded as", () => {
  it("carries the submission time, the manifest root and the commitment", () => {
    const r = receipt();
    // The SEALING time, which is the only time that exists when this file is written: the gate
    // requires the file on disk before the commit transaction exists, so there is no confirmation
    // time and no transaction hash to carry.
    expect(r.savedAt).toBe(1_763_500_000_000);
    expect(r.sealedAt).toBe("2025-11-18T21:06:40.000Z");
    expect(r.manifestRoot).toBe(ROOT);
    expect(r.commitHash).toBe(`0x${"22".repeat(32)}`);
    // And the terms hash beside the root: the root says which documents the bid answered, the hash
    // says which terms were accepted, and a receipt with one and not the other is half a record.
    expect(r.termsHash).toBe(TERMS);
    // The commitment is `keccak256(abi.encode(registry, …))`, so without the contract address the
    // commitment above can be neither recomputed nor found on chain by anyone but this application.
    expect(r.registry).toBe(REGISTRY);
    // There is no transaction hash in it, and no field pretending there could be.
    expect(Object.keys(r)).not.toContain("commitTx");
    expect(Object.keys(r)).not.toContain("txHash");
  });

  it("carries the deriving address and the salt, because it is also the reveal file", () => {
    const r = receipt();
    expect(r.salt).toBe(`0x${"11".repeat(32)}`);
    expect(r.derivedBy).toBe("0x00000000000000000000000000000000000000c2");
    expect(r.saltSource).toBe("signature");
    // A random secret says so, and names nobody. `bidForServer` is the allowlist of what may leave
    // the browser and neither of these is on it; this file is the bidder's own.
    const random = bidReceipt({
      bid: bid({ saltSource: "random", derivedBy: null }),
      registry: REGISTRY,
      manifestRoot: ROOT,
      termsHash: TERMS,
    });
    expect(random.saltSource).toBe("random");
    expect(random.derivedBy).toBeNull();
  });

  it("says plainly that losing it may forfeit the deposit", () => {
    expect(RECEIPT_KEEP_SAY).toBe(
      "Keep this file. It holds the secret that opens the sealed bid recorded below, and a sealed bid that is never revealed forfeits its deposit to the buyer — nothing in the contract returns it. The browser you bid from holds a copy of that secret until its storage is cleared, and a secret whose saltSource below says signature can be derived again by signing from the address in derivedBy; a random one cannot be derived by anything. This file is the copy that survives losing the browser.",
    );
    // In the file, and first in it, because a JSON file is read from the top.
    expect(receipt().keepThisFile).toBe(RECEIPT_KEEP_SAY);
    expect(Object.keys(receipt())[0]).toBe("keepThisFile");
    // It does not overstate what the file is. This browser's own record can reveal the bid too,
    // right up until the browser is gone, and `WARN_SAFE_SECRET` and `SAFE_CANNOT_SIGN_SAY` were
    // both corrected on this branch for saying otherwise.
    expect(RECEIPT_KEEP_SAY).not.toContain("the only");
    expect(RECEIPT_KEEP_SAY).not.toContain("only way");
    // And it instructs no control: this is a JSON file read outside the application, where there
    // is no button to press and no file to choose.
    for (const control of ["click", "button", "press", "upload", "choose a file"]) {
      expect(RECEIPT_KEEP_SAY.toLowerCase()).not.toContain(control);
    }
  });

  it("is stable for the same bid, so two downloads do not disagree", () => {
    // Byte-identical, which is what makes the re-offer after the commit a re-offer of the SAME
    // file rather than a second document. A `Date.now()`, a counter or any randomness inside the
    // builder would fail this line.
    expect(JSON.stringify(receipt(), null, 2)).toBe(JSON.stringify(receipt(), null, 2));
    // Including the order of the keys, which is what a diff of two downloads would show.
    expect(Object.keys(receipt())).toEqual(Object.keys(receipt()));
    // And two different bids do not collapse onto one receipt, which is what would make the line
    // above true for the wrong reason.
    expect(JSON.stringify(receipt())).not.toBe(JSON.stringify(receipt({ price: "12500001" })));
  });

  it("is read back by the reveal surface, which is the same file", () => {
    // THE CROSS-SURFACE GUARANTEE. `readRevealFile` takes nine fields off the TOP LEVEL and
    // refuses a file missing or malformed in any of them, so a receipt that nested the bid would
    // break the reveal of every bid sealed after this change.
    const text = JSON.stringify(receipt(), null, 2);
    const read = readRevealFile(text);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.secret).toEqual({
      chainId: 5042002,
      rfqId: 7,
      bidder: "0x00000000000000000000000000000000000000b1",
      price: "12500000",
      deliverySeconds: 1_209_600,
      proposalHash: `0x${"cd".repeat(32)}`,
      salt: `0x${"11".repeat(32)}`,
      derivedBy: "0x00000000000000000000000000000000000000c2",
      saltSource: "signature",
    });
    // The added fields are at the top level beside them, not under a sub-object.
    const parsed = JSON.parse(text) as Record<string, unknown>;
    for (const field of [
      "chainId",
      "rfqId",
      "bidder",
      "price",
      "deliverySeconds",
      "proposalHash",
      "salt",
      "derivedBy",
      "saltSource",
    ]) {
      expect(Object.hasOwn(parsed, field)).toBe(true);
    }
  });

  it("keeps a price past 2^53 as a decimal string the parse cannot round", () => {
    // A price in millionths of a USDC passes 2^53 well inside `uint128`. A JSON number would be
    // read as a double and silently rounded, giving a preimage that recomputes to a hash nothing
    // matches — which is a deposit, not a display bug.
    const big = "90071992547409931";
    const text = JSON.stringify(receipt({ price: big }), null, 2);
    expect(text).toContain(`"price": "${big}"`);
    const parsed = JSON.parse(text) as { price: unknown };
    expect(typeof parsed.price).toBe("string");
    expect(parsed.price).toBe(big);
    expect(BigInt(parsed.price as string)).toBe(BigInt(big));
    const read = readRevealFile(text);
    expect(read.ok).toBe(true);
  });

  it("states no pack version and no terms hash it cannot vouch for", () => {
    // The record this browser kept from an earlier visit was sealed against whatever was published
    // THEN. Stating today's root would put a value in the file that the bid never priced, which is
    // a false claim in the one document the bidder would hand to a lawyer.
    const r = bidReceipt({ bid: bid(), registry: REGISTRY, manifestRoot: null, termsHash: null });
    expect(r.manifestRoot).toBeNull();
    expect(r.termsHash).toBeNull();
    // The registry is not nulled with them, because it cannot drift: it is the address the
    // commitment was computed over whenever the bid was sealed.
    expect(r.registry).toBe(REGISTRY);
    // And it is still the reveal file.
    expect(readRevealFile(JSON.stringify(r, null, 2)).ok).toBe(true);
  });

  it("reads an unreadable sealing time as no sealing time rather than throwing", () => {
    // `new Date(NaN).toISOString()` throws, and a throw in the builder is a download that did not
    // happen — which at the gate is a transaction that is never offered. One caller writes out a
    // record that came back out of this browser's own storage, where a hand-edited value is
    // possible, so this is reachable.
    for (const savedAt of [Number.NaN, 1.5, 8.64e15 + 1, -8.64e15 - 1]) {
      const r = bidReceipt({
        bid: bid({ savedAt }),
        registry: REGISTRY,
        manifestRoot: ROOT,
        termsHash: TERMS,
      });
      expect(r.sealedAt).toBeNull();
      // And the raw value is still carried, because it is what the record says: the receipt does
      // not quietly drop the field it could not render.
      expect(Object.hasOwn(r, "savedAt")).toBe(true);
    }
    // The edges of the range `Date` can represent are read, not refused.
    expect(
      bidReceipt({
        bid: bid({ savedAt: 0 }),
        registry: REGISTRY,
        manifestRoot: ROOT,
        termsHash: TERMS,
      }).sealedAt,
    ).toBe("1970-01-01T00:00:00.000Z");
  });
});
