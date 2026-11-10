import type { VerificationStatus } from "@sealedrfq/db/workspace";

/**
 * The four verification tiers the RFC wants a directory to tell apart (section 9.6, item 4), and
 * which of them the data can honestly stand behind.
 *
 * Two of the four have no record anywhere in the schema. They are listed here, with what each would
 * need, rather than approximated from something nearby: a wallet link proves one user held a key, a
 * qualification on Arc is per wallet and per tender, and neither is a statement about an
 * organization. A badge that reads "verified" next to a supplier is used to decide who may bid, so
 * an overstated one does the most damage of anything on this page.
 */
export type Standing = {
  /** The RFC tier this status can support, or null when it supports none above self-declared. */
  tier: "self-declared" | "company verified";
  label: string;
  cls: string;
  says: string;
  doesNotSay: string;
};

const NOT_AN_IDENTITY_OR_QUALIFICATION =
  "It is not an identity check on any person and not a qualification for any tender.";

export function standing(status: VerificationStatus): Standing {
  switch (status) {
    case "issuer_verified":
      return {
        tier: "company verified",
        label: "Company verified (as recorded)",
        cls: "p-awarded",
        says: "The organisation's record says an issuer verified the company.",
        doesNotSay: `The record holds no issuer, no date and no evidence, nothing in this application sets it, and nothing expires it. ${NOT_AN_IDENTITY_OR_QUALIFICATION}`,
      };
    case "pending":
      return {
        tier: "self-declared",
        label: "Self-declared, check pending",
        cls: "p-award",
        says: "A company check was started and has no result.",
        doesNotSay: "Treat it as self-declared until it resolves.",
      };
    case "expired":
      return {
        tier: "self-declared",
        label: "Self-declared, verification lapsed",
        cls: "p-none",
        says: "A company verification was recorded once and has lapsed.",
        doesNotSay: "It no longer counts for anything.",
      };
    case "revoked":
      return {
        tier: "self-declared",
        label: "Verification revoked",
        cls: "p-noaward",
        says: "A company verification was recorded and then withdrawn.",
        doesNotSay: "Do not rely on anything the company said about itself.",
      };
    default:
      return {
        tier: "self-declared",
        label: "Self-declared",
        cls: "p-none",
        says: "The organisation described itself. Nobody has checked it.",
        doesNotSay: NOT_AN_IDENTITY_OR_QUALIFICATION,
      };
  }
}

export const UNREPRESENTED_TIERS: { tier: string; needs: string }[] = [
  {
    tier: "Identity verified",
    needs:
      "A record that a named person with authority for this organisation was verified, by whom and when, tied to the organisation rather than to a user's wallet. No such record exists: wallet links prove a user held a key, and the profile fields are not an identity check.",
  },
  {
    tier: "Criterion qualified",
    needs:
      "A qualification against a stated criterion, read for this organisation. An organisation-to-wallet link does exist, through organization_signers to wallet_links, but both are scoped to the viewer: a session sees only its own organisation's signers and only its own user's wallet links, so a directory can never read another organisation's. Qualification itself is recorded on Arc per wallet and per tender, and a directory listing is not scoped to one tender or criterion.",
  },
];
