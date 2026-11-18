/**
 * What a supplier is asked to prove, and what that does and does not mean.
 *
 * Concordium identities can carry company attributes — `legalName`, `legalCountry`,
 * `businessNumber`, `registrationAuth`, `lei` — as well as personal ones. For procurement the
 * company attributes are the interesting half: they come from an identity provider that checked
 * a registration, not from the holder.
 *
 * Be precise about the claim. A verified Concordium identity says an identity provider checked
 * documents at some point and has not revoked the credential. It is **not**:
 *
 *   - proof the company is currently trading, solvent, or in good standing
 *   - proof the holder may contract on the company's behalf
 *   - proof of beneficial ownership
 *   - a sanctions, debarment or conflict-of-interest check
 *
 * The RFC says this in four places and it belongs in the UI, not only here. A buyer who reads
 * "verified" as "vetted" has been misled by us, not by Concordium.
 *
 * Kept free of `@concordium/web-sdk` so the web app can show and compare statements without its
 * wasm; the structures are plain JSON and the wallet takes them as they are.
 */

/** Attributes an identity provider may attest to. The company half is what procurement wants. */
export const COMPANY_ATTRIBUTES = [
  "legalName",
  "legalCountry",
  "businessNumber",
  "registrationAuth",
  "lei",
] as const;

export type AtomicStatement =
  | { type: "RevealAttribute"; attributeTag: string }
  | { type: "AttributeInSet"; attributeTag: string; set: string[] }
  | { type: "AttributeNotInSet"; attributeTag: string; set: string[] }
  | { type: "AttributeInRange"; attributeTag: string; lower: string; upper: string };

/** An identity-credential statement, qualified by which identity providers are acceptable. */
export type IdentityCredentialStatement = {
  idQualifier: { type: "cred"; issuers: number[] };
  statement: AtomicStatement[];
};

export type QualificationPolicy = {
  /**
   * Identity providers whose attestations the buyer accepts, by index. Empty means none, which is
   * refused rather than silently meaning "any": a policy that accepts every issuer should have to
   * say so.
   */
  issuers: number[];
  /**
   * ISO 3166-1 alpha-2 codes the tender is open to. The supplier proves membership without
   * revealing which one, so a losing bidder does not disclose where it is registered.
   */
  allowedCountries: string[];
  /**
   * Attributes the buyer needs in the clear to award and pay — a registration number it can look
   * up. Keep it short: everything here stops being private the moment a bid is revealed.
   */
  reveal?: string[];
  /** Prove against company registration rather than personal residence. */
  basis?: "company" | "residence";
};

/**
 * Build the statement a supplier is asked to prove.
 *
 * Set membership rather than reveal for the country, because a buyer needs to know the supplier is
 * inside the tender's jurisdiction and does not need to know which country that is. Revealing it
 * would leak the bidder's identity in a thin market.
 */
export function qualificationStatement(policy: QualificationPolicy): [IdentityCredentialStatement] {
  if (policy.issuers.length === 0) {
    throw new Error("a qualification policy must name at least one accepted identity provider");
  }
  if (policy.allowedCountries.length === 0) {
    throw new Error("a qualification policy must allow at least one country");
  }
  for (const code of policy.allowedCountries) {
    if (!/^[A-Z]{2}$/.test(code)) {
      throw new Error(`${code} is not an ISO 3166-1 alpha-2 country code`);
    }
  }
  const countryTag = policy.basis === "residence" ? "countryOfResidence" : "legalCountry";
  const statement: AtomicStatement[] = [
    // Sorted so the same policy always produces the same statement, which is what lets the
    // verifier compare what was proved with what was asked without caring about order.
    { type: "AttributeInSet", attributeTag: countryTag, set: [...policy.allowedCountries].sort() },
  ];
  for (const tag of [...(policy.reveal ?? [])].sort()) {
    if (tag === countryTag) {
      throw new Error(
        `${tag} is already proven by set membership; revealing it as well discards that privacy`,
      );
    }
    statement.push({ type: "RevealAttribute", attributeTag: tag });
  }
  return [
    {
      idQualifier: { type: "cred", issuers: [...policy.issuers].sort((a, b) => a - b) },
      statement,
    },
  ];
}

/**
 * One line a buyer or supplier can read, describing exactly what the proof will show. Shown
 * before the wallet prompt, because approving a proof you have not understood is the failure mode
 * this whole flow exists to avoid.
 *
 * WHY THE TWO BASES GET DIFFERENT SUBJECTS, AND NOT JUST A DIFFERENT VERB. This used to read
 * "Proves the supplier is {resident|registered} in one of …" for both, varying one word. That is
 * wrong for `residence` and the wrongness grew: `countryOfResidence` is a **personal** attribute —
 * where the human holding the credential lives — while "the supplier" is the company. Since a
 * qualification seat now belongs to the organisation, a page that frames every other sentence
 * around the company and then says "the supplier is resident in Denmark" invites exactly the
 * reading it must not get: that somebody checked where the company is established. Nobody did.
 *
 * So the residence basis names the **person signing** and says outright that the company's own
 * registration was not what was checked. The company basis is unchanged, because there
 * "the supplier is registered" is literally what `legalCountry` attests.
 *
 * This matters beyond tidiness: decision 4 of the supplier-participation spec says identity is
 * here for **legal recourse** — "if a supplier commits fraud there must be a verified legal entity
 * to pursue". Under a residence policy with nothing revealed there is no verified legal entity, only
 * a country for one individual. The sentence has to stop implying otherwise until the policy itself
 * changes.
 */
export function describeStatement(policy: QualificationPolicy): string {
  const countries = [...policy.allowedCountries].sort().join(", ");
  const revealed = policy.reveal?.length
    ? ` It also reveals ${[...policy.reveal].sort().join(" and ")}.`
    : "";
  const personal = policy.basis === "residence";
  const proves = personal
    ? `Proves the person signing is resident in one of ${countries}, without revealing which.`
    : `Proves the supplier is registered in one of ${countries}, without revealing which.`;
  // Only for the personal basis: the company basis does establish where the company is registered,
  // so saying it was not checked there would be false in the other direction.
  const whoWasChecked = personal
    ? " That is an attribute of a person, not of the company: where the company itself is registered is not what was checked."
    : "";
  return `${proves}${revealed}${whoWasChecked} It does not prove the company is trading, solvent, or that the signer may contract for it.`;
}

/**
 * The exact bytes the nullifier's HMAC is fed, separate so the property that matters can be tested
 * with values the typed kind would never permit.
 *
 * Each variable-length field that is followed by another is length-prefixed, so no way of moving
 * characters across a field boundary yields the same bytes: `tender:1` + `2...` cannot collide with
 * `tender:12` + `...`, and a kind cannot absorb the front of a tender or a subject. The subject is
 * last, so it needs no prefix. The kind keeps two namespaces apart; it is not written anywhere
 * beside the nullifier, so nothing on-chain records which kind produced a given value.
 */
export function nullifierPreimage(
  subjectKind: string,
  tenderId: number | string,
  subject: string,
): Buffer {
  const tender = `${tenderId}`;
  return Buffer.from(
    `${subjectKind.length}:${subjectKind}${tender.length}:${tender}${subject}`,
    "utf8",
  );
}

/**
 * The nullifier: what stops one entity bidding twice from two wallets.
 *
 * `ConcordiumQualifier` records one nullifier per tender and refuses a second wallet claiming the
 * same one, which is what a minimum-bidder rule has to mean to mean anything. The value has to be
 *
 *   - **stable** for the same prover, so a second wallet collides with the first
 *   - **scoped to one tender**, so bids cannot be linked across tenders by comparing nullifiers
 *   - **one-way**, so an on-chain value does not identify the supplier
 *
 * HMAC over a server-held secret gives all three. The secret matters: without it, anyone could
 * compute the nullifier for a known credential and check whether that supplier bid, which is the
 * linkage the scoping was there to prevent.
 *
 * **What this does not do.** It binds a *credential*, not a person. One Concordium identity can
 * back several credentials, each with its own identifier, so a determined supplier can obtain two
 * and bid twice. Closing that needs an identity-level nullifier, which the account-credential
 * presentation does not expose. Written down here rather than discovered later: a minimum-bidder
 * count is resistant to casual duplication, not to a deliberate sybil.
 */
export async function deriveNullifier(input: {
  /** What `subject` identifies: the value the proof spoke for, or the organisation it was resolved to. */
  subject: string;
  /**
   * Which kind of thing `subject` is. Part of the preimage, so a credential identifier and an
   * organisation id that happen to be the same string still get different nullifiers, and a value of
   * one kind cannot be presented as the other. (The kind is not stored beside the nullifier, so a
   * reader of the chain cannot tell which kind produced a given value.) Required, with no default: a caller that could
   * omit it would get one, and a default is how two namespaces merge by accident. Exactly two kinds;
   * a verified company registration number would be a third, added deliberately and not before.
   */
  subjectKind: "credential" | "organisation";
  tenderId: number | string;
  /** At least 32 bytes. Not derivable from anything public. */
  secret: Uint8Array;
}): Promise<`0x${string}`> {
  if (input.secret.length < 32) {
    throw new Error("the nullifier secret must be at least 32 bytes");
  }
  if (!input.subject) throw new Error("a nullifier needs a subject");
  const { createHmac } = await import("node:crypto");
  const mac = createHmac("sha256", Buffer.from(input.secret));
  mac.update(nullifierPreimage(input.subjectKind, input.tenderId, input.subject));
  return `0x${mac.digest("hex")}`;
}
