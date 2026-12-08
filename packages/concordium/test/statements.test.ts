import { describe, expect, it } from "vitest";
import {
  type QualificationPolicy,
  deriveNullifier,
  describeStatement,
  nullifierPreimage,
  qualificationStatement,
} from "../src/statements.js";

const POLICY: QualificationPolicy = {
  issuers: [0],
  allowedCountries: ["SE", "DK", "NO"],
  reveal: ["businessNumber"],
};

describe("the qualification statement", () => {
  it("proves country by set membership, not by revealing it", () => {
    // A thin market is a small market. Revealing the country of a losing bid can identify the
    // bidder, so the tender asks whether they are inside the jurisdiction, not where they are.
    const [s] = qualificationStatement(POLICY);
    const country = s.statement.find((a) => a.attributeTag === "legalCountry");
    expect(country?.type).toBe("AttributeInSet");
    expect(
      s.statement.some((a) => a.type === "RevealAttribute" && a.attributeTag === "legalCountry"),
    ).toBe(false);
  });

  it("is stable for the same policy whatever order it was written in", () => {
    // The verifier compares what was proved with what was asked. That comparison is only
    // meaningful if the same policy always produces the same statement.
    const a = qualificationStatement(POLICY);
    const b = qualificationStatement({
      issuers: [0],
      allowedCountries: ["NO", "SE", "DK"],
      reveal: ["businessNumber"],
    });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("defaults to company registration rather than personal residence", () => {
    expect(qualificationStatement(POLICY)[0].statement[0].attributeTag).toBe("legalCountry");
    expect(
      qualificationStatement({ ...POLICY, basis: "residence" })[0].statement[0].attributeTag,
    ).toBe("countryOfResidence");
  });

  it("refuses a policy that accepts no issuer, rather than reading it as accepting any", () => {
    expect(() => qualificationStatement({ ...POLICY, issuers: [] })).toThrow(/identity provider/);
  });

  it("refuses a policy with no allowed country, or a code that is not one", () => {
    expect(() => qualificationStatement({ ...POLICY, allowedCountries: [] })).toThrow(/country/);
    expect(() => qualificationStatement({ ...POLICY, allowedCountries: ["Sweden"] })).toThrow(
      /alpha-2/,
    );
    expect(() => qualificationStatement({ ...POLICY, allowedCountries: ["se"] })).toThrow(
      /alpha-2/,
    );
  });

  it("refuses to reveal the attribute it just proved privately", () => {
    // Asking for both discards the privacy the set membership bought, which is almost certainly
    // a mistake rather than an intention.
    expect(() => qualificationStatement({ ...POLICY, reveal: ["legalCountry"] })).toThrow(
      /discards that privacy/,
    );
  });

  it("describes itself in terms a buyer can check against what they wanted", () => {
    const text = describeStatement(POLICY);
    expect(text).toContain("DK, NO, SE");
    expect(text).toContain("without revealing which");
    expect(text).toContain("businessNumber");
    // The limits are part of the description, not a footnote elsewhere. A buyer who reads
    // "verified" as "vetted" has been misled by us, not by Concordium.
    expect(text).toMatch(/does not prove .*trading, solvent/);
    // The company basis really does establish where the company is registered, so it must NOT
    // carry the personal-attribute disclaimer the residence basis needs.
    expect(text).toContain("Proves the supplier is registered");
    expect(text).not.toContain("person signing");
    expect(text).not.toContain("not what was checked");
  });

  /**
   * The live deployment runs `basis: "residence"`, and nothing asserted what that says until now —
   * which is how it kept claiming the wrong subject. `countryOfResidence` is where a *person*
   * lives; "the supplier" is the company. Since a seat belongs to the organisation, a description
   * that says "the supplier is resident in Denmark" reads as somebody having checked where the
   * company is established, and nobody did.
   */
  it("names a person, not the company, when the basis is personal residence", () => {
    const text = describeStatement({ ...POLICY, basis: "residence", reveal: [] });
    expect(text).toContain("Proves the person signing is resident");
    expect(text).not.toContain("the supplier is resident");
    expect(text).toContain("not of the company");
    expect(text).toContain("where the company itself is registered is not what was checked");
    // The pre-existing limits survive the change rather than being replaced by the new sentence.
    expect(text).toMatch(/does not prove .*trading, solvent/);
  });
});

describe("the nullifier", () => {
  const secret = new Uint8Array(32).fill(7);
  const subject = "did:ccd:testnet:cred/aabb";

  it("is the same for the same prover and tender", async () => {
    expect(await deriveNullifier({ subjectKind: "credential", subject, tenderId: 1, secret })).toBe(
      await deriveNullifier({ subjectKind: "credential", subject, tenderId: 1, secret }),
    );
  });

  it("differs across tenders, so bids cannot be linked by comparing them", async () => {
    expect(
      await deriveNullifier({ subjectKind: "credential", subject, tenderId: 1, secret }),
    ).not.toBe(await deriveNullifier({ subjectKind: "credential", subject, tenderId: 2, secret }));
  });

  it("differs across provers, which is what makes a second wallet collide", async () => {
    expect(
      await deriveNullifier({ subjectKind: "credential", subject, tenderId: 1, secret }),
    ).not.toBe(
      await deriveNullifier({
        subjectKind: "credential",
        subject: `${subject}cc`,
        tenderId: 1,
        secret,
      }),
    );
  });

  it("cannot be computed without the secret", async () => {
    const other = new Uint8Array(32).fill(8);
    expect(
      await deriveNullifier({ subjectKind: "credential", subject, tenderId: 1, secret }),
    ).not.toBe(
      await deriveNullifier({ subjectKind: "credential", subject, tenderId: 1, secret: other }),
    );
  });

  it("cannot be confused by a tender id that runs into the subject", async () => {
    // Without length prefixing, tender 1 with subject "2x" and tender 12 with subject "x" would
    // hash the same bytes and collide, letting one supplier's nullifier block another's.
    expect(
      await deriveNullifier({ subjectKind: "credential", subject: "2x", tenderId: 1, secret }),
    ).not.toBe(
      await deriveNullifier({ subjectKind: "credential", subject: "x", tenderId: 12, secret }),
    );
  });

  it("refuses a weak secret or a missing subject", async () => {
    await expect(
      deriveNullifier({
        subjectKind: "credential",
        subject,
        tenderId: 1,
        secret: new Uint8Array(16),
      }),
    ).rejects.toThrow(/at least 32 bytes/);
    await expect(
      deriveNullifier({ subjectKind: "credential", subject: "", tenderId: 1, secret }),
    ).rejects.toThrow(/subject/);
  });

  it("is a 32-byte hex value, which is what the contract stores", async () => {
    expect(
      await deriveNullifier({ subjectKind: "credential", subject, tenderId: 1, secret }),
    ).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("gives different nullifiers to the same value under different subject kinds", async () => {
    const secret = new Uint8Array(32).fill(7);
    const asCredential = await deriveNullifier({
      subject: "x",
      subjectKind: "credential",
      tenderId: 1,
      secret,
    });
    const asOrganisation = await deriveNullifier({
      subject: "x",
      subjectKind: "organisation",
      tenderId: 1,
      secret,
    });
    expect(asCredential).not.toEqual(asOrganisation);
  });
});

describe("nullifierPreimage", () => {
  const text = (k: string, t: number | string, s: string) =>
    nullifierPreimage(k, t, s).toString("utf8");

  it("cannot be made to collide by moving characters between the kind and the rest", () => {
    // Without the kind prefix both of these are `a1:12:2yz`. The typed union could never produce
    // them, which is why the preimage is tested directly.
    expect(text("a", "1", "2:2yz")).not.toBe(text("a1:1", "2y", "z"));
  });

  it("cannot be made to collide through a colon-bearing tender id or a multibyte subject", () => {
    /*
     * THE FIRST PAIR IS THE TENDER'S OWN LENGTH PREFIX, and it is here because every other
     * assertion in this test survived deleting that prefix.
     *
     * The subject is last and needs no prefix of its own; the tender is not last, so without one
     * the boundary between the tender and the subject is wherever the reader decides. `12` + `x`
     * and `1` + `2x` then produce the same bytes, which means one tender's nullifier is another
     * tender's — the exact unlinkability the scoping exists for, lost without a colon anywhere in
     * sight. The pairs below need a colon to construct their collision, which is why none of them
     * noticed: this one does not.
     */
    expect(text("a", "12", "x")).not.toBe(text("a", "1", "2x"));
    expect(text("organisation", "71", "")).not.toBe(text("organisation", "7", "1"));

    expect(text("organisation", "1:2", "x")).not.toBe(text("organisation", "1", "2:x"));
    expect(text("a", "1:1", "z")).not.toBe(text("a", "1", "1:z"));
    expect(text("a", "1", "é")).not.toBe(text("a", "1", "e"));
    expect(text("a", "1", "日本")).not.toBe(text("a", "1", "日"));
  });

  it("separates the two real kinds for the same tender and subject", () => {
    expect(text("credential", 1, "x")).not.toBe(text("organisation", 1, "x"));
  });
});
