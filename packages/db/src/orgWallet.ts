import { withTenant } from "./index.js";

/**
 * Whether an address is a live wallet link of the ORGANISATION, and what kind of account it is.
 *
 * One question, asked by the two qualification routes before a seat is claimed. The seat matters
 * more than the answer's shape: `claimedBy[tenderId][nullifier]` is written once, the nullifier's
 * subject is the organisation, and `revoke` leaves `claimedBy` set — so an address recorded by
 * mistake holds the company's only seat on that tender for good, and this is the last check at
 * which the mistake is still recoverable.
 *
 * WHY THIS IS NOT `listMemberWallets`, which is what the routes used to ask. That function has no
 * organisation filter in its SQL and relies on row-level security, and the two permissive policies
 * on `wallet_links` OR together to something user-scoped for anybody who is not an administrator:
 * `wallet_links_own` (0011) is `user_id = app.current_user_id()`, and
 * `wallet_links_org_admin_read` (0016) adds `app.is_org_admin() AND app.is_org_member(user_id)`.
 * So a member saw only their own links. Since 0011's `wallet_links_live_address` is a GLOBAL unique
 * index on `(chain_namespace, chain_id, lower(address)) WHERE revoked_at IS NULL`, exactly one
 * person in the cluster may hold a live link for the company Safe — and every colleague therefore
 * resolved to "not linked" and was refused, with the copy telling them to link a wallet that index
 * forbids them to link. The recommended custody path, a company-owned Safe, was the one that broke.
 *
 * SO THE ANSWER COMES FROM A SCALAR AND NO POLICY WAS WIDENED. `app.org_live_wallet_kind` (0036) is
 * `SECURITY DEFINER`, confirms the caller is acting for the organisation it is asked about, and
 * returns the account type of a live link held by ANY member — or NULL. It discloses exactly one
 * value about an address the caller already named: not which colleague linked it, not what else the
 * organisation has linked, not a list anybody can enumerate. Widening the admin policy to every
 * member would have answered the same question by handing over the whole list.
 *
 * WHERE THE REFUSALS LIVE, in the sense `participation.ts` means it.
 *
 * Nothing here pre-checks the rule. "Is this address the organisation's?" is the function's own
 * question and asking it twice would be the second layer in front of a rule that makes the test of
 * the rule keep passing after the rule is gone. What this module does hold is the states in which
 * the question cannot be asked at all, and they are told apart because they are not the same fact:
 *
 *   `null`          there is no live link of this organisation's for that address. A fact about the
 *                   address, and the caller's to act on.
 *   a thrown error  we could not find out. A fact about us. The callers turn this into "we could
 *                   not check" and never into "that wallet is not linked" — a supplier told their
 *                   wallet is unlinked when the truth is that the lookup failed goes off to re-link
 *                   a wallet that was linked all along, and nobody goes to look at our database.
 */

/**
 * A refusal a caller can show, or log.
 *
 * Its own class rather than `SignerError`: nominating a signer and checking an address are
 * different acts with different consequences, and the one surface that catches this does not catch
 * that. It is deliberately NOT thrown for "no live link" — that is `null`, an ordinary answer.
 */
export class OrgWalletError extends Error {}

/** What a wallet link records about the account, as 0013's CHECK bounds it. */
export type WalletKind = "eoa" | "contract";

/** The wallet being asked about, in CAIP-2 terms, as `wallet_links` stores it. */
export type WalletRef = {
  /** `eip155` for an EVM chain, `ccd` for Concordium. */
  chainNamespace: string;
  chainId: number;
  /** Either spelling of an EVM address; an exact one for any other namespace. See 0036. */
  address: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/*
 * EVERY SENTENCE THIS MODULE CAN RAISE, NAMED, AND NO TWO THE SAME — the rule
 * `qualificationBinding.ts` states at length: a guard exists to give a better message than a raw
 * SQLSTATE, so the test that proves the guard asserts the guard's own words, and that test is
 * worthless if the layer underneath says the same thing.
 */
const NOT_A_UUID = "that is not a user and an organisation this lookup can be made for";
const BAD_WALLET =
  "that is not a wallet to ask about (a namespace, a whole chain number and an address are all needed)";
/** 0036's own 42501: `p_org` is not `app.active_org()`, so the session cannot ask about it. */
const NOT_ACTING_FOR_THAT_ORG =
  "that organisation is not the one you are acting for, so its wallet links cannot be read on this session";
/** 0036 missing, or the grant to `sealedrfq_app` missing. A deployment fault, said as one. */
const LOOKUP_MISSING =
  "the organisation wallet lookup is not available in this database, which is a migration or grant that has not been applied";

/**
 * The account type of a live wallet link this organisation's people hold for `wallet`, or `null`.
 *
 * `userId` as well as `orgId`, in the order `registerInterest` and `bindCredentialToOrg` use, for
 * the same reason they do: `app.active_org()` (0007) returns the organisation named on the session
 * only when the session's own user is a member of it, so naming an organisation is a claim and not
 * a grant. Both values come from the server's session and never from a request body — an `orgId`
 * taken from a caller would let anyone who can POST ask whether an address is a rival's.
 */
export async function orgLiveWalletKind(
  userId: string,
  orgId: string,
  wallet: WalletRef,
): Promise<WalletKind | null> {
  // `typeof` before the regex, because this is reachable from untyped JavaScript and
  // `UUID.test(undefined)` would coerce rather than refuse.
  if (typeof userId !== "string" || !UUID.test(userId)) throw new OrgWalletError(NOT_A_UUID);
  if (typeof orgId !== "string" || !UUID.test(orgId)) throw new OrgWalletError(NOT_A_UUID);
  if (
    typeof wallet?.chainNamespace !== "string" ||
    wallet.chainNamespace.length < 1 ||
    typeof wallet.chainId !== "number" ||
    !Number.isInteger(wallet.chainId) ||
    typeof wallet.address !== "string" ||
    wallet.address.length < 1
  ) {
    throw new OrgWalletError(BAD_WALLET);
  }

  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<{ kind: WalletKind | null }>(
        "SELECT app.org_live_wallet_kind($1, $2, $3, $4) AS kind",
        [orgId, wallet.chainNamespace, wallet.chainId, wallet.address],
      );
      // A scalar function always returns one row, so `rows[0]` is there; `?? null` is for the day
      // this statement is changed into one that might not return a row.
      return rows[0]?.kind ?? null;
    });
  } catch (e) {
    throw asOrgWalletError(e);
  }
}

/**
 * The lookup's error mapping.
 *
 * Short, because the interesting answer — no live link — is not an error. What is left is the
 * states in which the question could not be put, and each gets its own sentence so that whoever
 * reads a log knows whether to look at the session or at the schema.
 */
function asOrgWalletError(e: unknown): Error {
  if (e instanceof OrgWalletError) return e;
  const { code, message } = e as { code?: string; message?: string };
  // 42501 insufficient_privilege, and TWO UNRELATED FAULTS SHARE IT. 0036 raises it for "you are
  // not acting for that organisation", and Postgres raises it for "EXECUTE was never granted on
  // this function" — a session problem and a deployment problem, which send whoever reads the log
  // to different places. They are told apart on the message because that is the only thing that
  // distinguishes them; a missing grant is grouped with a missing function, since both mean 0036
  // did not land here in full.
  if (code === "42501") {
    return new OrgWalletError(
      /permission denied/i.test(message ?? "") ? LOOKUP_MISSING : NOT_ACTING_FOR_THAT_ORG,
    );
  }
  // 42883 undefined_function: 0036 has not been applied here at all.
  if (code === "42883") return new OrgWalletError(LOOKUP_MISSING);
  // 22023 invalid_parameter_value: 0036's null-argument raise, which the guard above refuses first.
  // Mapped for a future caller that reaches the function another way.
  if (code === "22023") return new OrgWalletError(BAD_WALLET);
  // Anything else — a connection that dropped, a statement timeout — is returned as it is. It is
  // not a refusal and must not be dressed as one: the callers report a failed lookup as ours to fix
  // and the original error is what names the cause in the log.
  return e as Error;
}
