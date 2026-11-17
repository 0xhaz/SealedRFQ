/**
 * The qualification policy this deployment asks suppliers to prove, in one place.
 *
 * One place because the statement sent to the wallet and the statement checked on the way back
 * have to be identical. If the request and the check could drift, the check would be verifying a
 * question nobody asked.
 *
 * The policy is deliberately narrow and its limits are stated wherever it is shown. A verified
 * Concordium identity means an identity provider checked documents and has not revoked the
 * credential. It is not evidence of trading status, solvency, authority to contract, beneficial
 * ownership, or any sanctions check.
 */
import {
  type QualificationPolicy,
  describeStatement,
  qualificationStatement,
} from "@sealedrfq/concordium";

/**
 * Identity provider 0 on Concordium testnet is the test issuer, which attests without checking
 * anything. That is fine for a demonstration and must never be read as a real attestation, which
 * is why the network is named next to it everywhere this policy is shown.
 */
export const QUALIFICATION_POLICY: QualificationPolicy = {
  issuers: [0],
  allowedCountries: ["DK", "FI", "NO", "SE"],
  basis: "residence",
};

export const QUALIFICATION_STATEMENT = qualificationStatement(QUALIFICATION_POLICY);
export const QUALIFICATION_DESCRIPTION = describeStatement(QUALIFICATION_POLICY);

/**
 * What a challenge is for: one tender, one bidder address.
 *
 * The bidder is in the purpose because the purpose is the only thing recorded with a challenge and
 * compared again when the proof comes back. A proof obtained for one address therefore fails
 * `wrong_purpose` when it is submitted for another, with no schema change.
 *
 * Lowercased so the checksummed and plain forms of one address cannot become two purposes. This
 * binds a proof to an address and nothing more: it does not show that whoever asked controls that
 * address. That needs the organisation-signer layer, which does not exist yet.
 */
export function purposeFor(
  tenderId: number | string,
  bidder: string,
  action: "bid" | "award" = "bid",
): string {
  return `tender:${tenderId}:${action}:${bidder.toLowerCase()}`;
}

/**
 * Whether this session may make a proof at all, and what the page says when it may not.
 *
 * WHY THE ACT IS GATED AND THE PAGE IS NOT. A qualification is now recorded against the
 * *organisation*, so the organisation has to come from the verified session. Taking it from
 * anything the caller supplies — a form field, a request body, a query parameter — would let a
 * competitor claim another company's one seat on a tender against an address they control. The
 * page itself stays public: it carries `QUALIFICATION_DESCRIPTION` and the limits of the proof,
 * which are disclosures and not privileges.
 *
 * SAID HERE RATHER THAN IN THE PAGE because a supplier arriving from a public notice is not an
 * error to be swallowed: they are two steps away, and the page has to name the step. These are
 * deliberately NOT the sentences the verify route refuses with. The route's refusals are the
 * enforcement; these are an explanation in front of it, and giving both the same words would make
 * the route's own tests unable to tell which layer answered — the defect this plan has already had
 * to fix once.
 */
export const PROVE_NEEDS_SIGN_IN =
  "Sign in to prove a qualification. The seat a proof claims belongs to a company, and which company that is is read from your session rather than from anything typed on this page.";

export const PROVE_NEEDS_ORGANISATION =
  "Register your company, or switch to it, and then prove. You are signed in, but no organisation is active on this session, and a qualification is recorded for a company rather than for a person.";

/**
 * The third state, and it is about us rather than about the reader.
 *
 * The session read also upserts the user and the organisation, so an outage arrives as a failed
 * read — and showing "sign in" then is wrong for somebody who already is and can do nothing about
 * it. The page below it is unchanged and still worth reading, which is the one useful thing to say.
 */
export const PROVE_SESSION_UNREADABLE =
  "Your session could not be read just now, so the proof cannot be made. Nothing is wrong with your account or your credential and nothing you hold has been used; this is ours to fix. Everything else on this page still applies.";

export type ProveAvailability =
  | { can: true }
  | { can: false; because: "signed-out" | "no-organisation" | "unreadable"; say: string };

export function proveAvailability(session: {
  signedIn: boolean;
  organisation: boolean;
  readable: boolean;
}): ProveAvailability {
  // First, because it is the one state that is not a fact about the caller: with the read failed,
  // `signedIn` is not false so much as unknown, and naming it would be a guess presented as advice.
  if (!session.readable) {
    return { can: false, because: "unreadable", say: PROVE_SESSION_UNREADABLE };
  }
  if (!session.signedIn) {
    return { can: false, because: "signed-out", say: PROVE_NEEDS_SIGN_IN };
  }
  // Signed in with no active organisation. Its own answer and not the sign-in one: telling somebody
  // who is already signed in to sign in is a dead end, and registering is a different next step.
  if (!session.organisation) {
    return { can: false, because: "no-organisation", say: PROVE_NEEDS_ORGANISATION };
  }
  return { can: true };
}

export function tenderFrom(value: string | string[] | undefined): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined) return null;
  // A tender id is a positive integer. Anything else is refused rather than coerced: `Number("")`
  // is 0 and `parseInt("3x")` is 3, and either would bind a proof to a tender nobody meant.
  if (!/^[1-9][0-9]{0,15}$/.test(raw.trim())) return null;
  return Number(raw.trim());
}
