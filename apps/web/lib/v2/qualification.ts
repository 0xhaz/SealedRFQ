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

/**
 * What the organisation's wallet links say about the address a seat would be claimed for.
 *
 * The organisation's, and that means any member's: a link made by one colleague answers for all of
 * them, because only one account anywhere may hold a live link for an address and the seat belongs
 * to the company either way. `lib/v2/bidderWallet.ts` is where that is resolved and carries the
 * reason it is not the asker's own links.
 *
 * The four answers are four different facts and `"unknown"` is not a worse `"unlinked"`: it means
 * the lookup failed, so nothing is known about the address at all.
 */
export type BidderAccountType = "eoa" | "contract" | "unlinked" | "unknown";

/**
 * Whose seat this is, said on the screen that claims it.
 *
 * Unconditional, because it is true of every proof made here: the nullifier's subject is the
 * organisation, so a company holds one seat per tender however many wallets its people hold.
 */
export const SEAT_BELONGS_TO_COMPANY =
  "The seat this proof claims belongs to your company rather than to you: one seat on this tender, however many wallets your colleagues hold. Whichever of you proves first takes it.";

/**
 * THE WALLET WARNINGS, ONE SENTENCE EACH AND NO TWO OF THEM THE SAME.
 *
 * Distinct wording is not tidiness here. These are what a supplier reads at the moment they decide
 * which address to spend an unrepeatable seat on, and a test that cannot tell two of them apart
 * cannot tell whether the screen is saying the right one — a defect this plan has already had to
 * fix twice in the routes. Each is asserted as a literal in `test/qualifyTender.test.ts`.
 */
export const SEAT_BINDS_TO_PERSONAL_WALLET =
  "That address is a personal wallet of your company's rather than a company Safe. Prove with it and your company's one seat on this tender is held by that address for good: revoking the qualification does not free the seat, and nobody — not you, not an operator here — can move it to another address, because transferring a seat is not built. A company-owned Safe is the wallet to bid from, because the seat then outlives whoever holds the keys.";

export const SEAT_BINDS_TO_COMPANY_SAFE =
  "That address is one of your company's linked Safes — linked by you or by a colleague, which counts the same — and it is the wallet to bid from: the seat it takes is held by the company and not by one person's keys. It still binds for this tender and cannot be moved to another address afterwards, so prove with the Safe you mean to bid from.";

/**
 * The refusal, and the ADVICE IN IT HAS TO BE POSSIBLE FOR WHOEVER READS IT.
 *
 * It used to end "link the wallet you mean to bid from", which for most readers could not be done:
 * `wallet_links_live_address` (0011) is a global unique index on a live
 * (namespace, chain, lower(address)), so one account anywhere holds the live link for an address.
 * While the check was user-scoped, every colleague of the person who had linked the company Safe
 * was refused and then told to do the one thing that index forbids. The check is organisation-wide
 * now (0036), so a colleague's link answers for everybody here — which leaves exactly one way to
 * reach this sentence with the address genuinely held elsewhere, and that is the case the advice
 * names.
 */
export const SEAT_WALLET_NOT_LINKED =
  "That address is not a live wallet link of your company's — nobody here has linked it, neither you nor a colleague — so no proof will be made for it. This is refused rather than warned about, because a seat taken by a mistyped address can never be freed: link that wallet from your own account and prove with it. If linking is refused because the address is already linked to another account, that account holds it and has to revoke its link first, because only one live link exists per address.";

export const SEAT_LINK_NOT_CHECKED =
  "That address could not be checked against your company's wallet links just now, so the proof cannot be made for it. That is not us saying the address is unlinked — we could not check — and it is ours to fix rather than yours.";

export const SEAT_TAKEN_BY_A_COLLEAGUE =
  "The seat is your company's and a colleague's wallet is already holding it. It cannot be moved to this address, by you or by us: moving a seat between wallets is not built yet, so bid this tender from the wallet that holds the seat.";

export type SeatWarning = {
  because:
    | "personal-wallet"
    | "company-safe"
    | "wallet-not-linked"
    | "link-not-checked"
    | "seat-taken";
  /** `warn` is the panel's red-edged note; `company-safe` is a confirmation and reads as a note. */
  tone: "warn" | "note";
  /** The bold opening line. Here rather than in the JSX, for the same reason `say` is. */
  heading: string;
  say: string;
};

/**
 * Which sentence the prove panel shows about the wallet, given what the server said about it.
 *
 * A FUNCTION RATHER THAN A CHAIN OF TERNARIES IN THE COMPONENT, because this suite has no jsdom and
 * no React Testing Library: a component cannot be rendered in a test, so a copy decision left in
 * JSX is a decision nothing checks. Here it is five branches with five literal assertions, the way
 * `packDocumentFromForm` is tested rather than the form, and the component keeps only the call.
 *
 * A TAKEN SEAT WINS over everything the wallet is. Once a colleague holds the seat, whether this
 * address is a Safe or a personal key changes nothing the reader can do about it, and advice about
 * which wallet to prove with would read as though proving again were the answer.
 *
 * `undefined` is "we have not asked yet" and says nothing: before the challenge call there is no
 * fact about the address, and inventing a reassurance there would be the one lie on the page.
 */
export function seatWarningFor(input: {
  accountType?: BidderAccountType | null;
  recorded?: { status: string; reason?: string } | null;
}): SeatWarning | null {
  if (input.recorded?.status === "not-recorded" && input.recorded.reason === "nullifier-used") {
    return {
      because: "seat-taken",
      tone: "warn",
      heading: "This tender's seat is already taken.",
      say: SEAT_TAKEN_BY_A_COLLEAGUE,
    };
  }
  switch (input.accountType) {
    case "eoa":
      return {
        because: "personal-wallet",
        tone: "warn",
        heading: "That is a personal wallet, and the seat will not come off it.",
        say: SEAT_BINDS_TO_PERSONAL_WALLET,
      };
    case "contract":
      return {
        because: "company-safe",
        tone: "note",
        heading: "Bidding from a company Safe.",
        say: SEAT_BINDS_TO_COMPANY_SAFE,
      };
    // Both routes refuse these two before a proof is made, so neither should reach the screen as a
    // state. They are answered anyway: if a route ever stops refusing, the screen says something
    // that fails closed instead of going silent about an address nobody checked.
    case "unlinked":
      return {
        because: "wallet-not-linked",
        tone: "warn",
        heading: "That address is not one of your company's.",
        say: SEAT_WALLET_NOT_LINKED,
      };
    case "unknown":
      return {
        because: "link-not-checked",
        tone: "warn",
        heading: "We could not check that address.",
        say: SEAT_LINK_NOT_CHECKED,
      };
    default:
      return null;
  }
}

export function tenderFrom(value: string | string[] | undefined): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined) return null;
  // A tender id is a positive integer. Anything else is refused rather than coerced: `Number("")`
  // is 0 and `parseInt("3x")` is 3, and either would bind a proof to a tender nobody meant.
  if (!/^[1-9][0-9]{0,15}$/.test(raw.trim())) return null;
  return Number(raw.trim());
}
