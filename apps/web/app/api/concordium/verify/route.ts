import { QUALIFICATION_STATEMENT, purposeFor } from "@/lib/v2/qualification";
import {
  precheckChallenge,
  verifyQualificationPresentation,
} from "@sealedrfq/concordium/presentation";
import { PostgresChallengeStore, bindCredentialToOrg } from "@sealedrfq/db";
import { NextResponse } from "next/server";
import { isAddress } from "viem";
import { recordQualification } from "@/lib/agent";
import { bidderAccountType } from "@/lib/v2/bidderWallet";
import { credentialDigest } from "@/lib/v2/credentialDigest";
import { optionalTenant } from "@/lib/v2/tenant";

export const dynamic = "force-dynamic";

const store = new PostgresChallengeStore();
const NETWORK = "Testnet" as const;

/*
 * EVERY REFUSAL THIS ROUTE ADDS, NAMED, AND NO TWO OF THEM THE SAME SENTENCE.
 *
 * Not tidiness, and not a style the project invented for fun: Task 3 of this plan shipped a guard
 * whose sentence was byte-identical to the database error it was meant to pre-empt, so no test
 * could tell the two layers apart even in principle, and deleting the guard left the test green.
 * The seven below are distinct from each other, distinct from the sentences the page shows in place
 * of the button (`PROVE_NEEDS_SIGN_IN`, `PROVE_NEEDS_ORGANISATION`, `PROVE_SESSION_UNREADABLE`),
 * distinct from the challenge route's words for the same three session states, and distinct from the
 * `nullifier-used` sentence `recordQualification` returns. `test/qualificationBinding.test.ts`
 * asserts each of them as a literal.
 *
 * The last two are the pair that must never be confused. A credential bound to ANOTHER
 * organisation is somebody else's seat and a refusal; this organisation having already bound this
 * credential on this tender is its own seat, is idempotent, and is not an error at all.
 */
const NOT_SIGNED_IN =
  "sign in before proving: the organisation a qualification is recorded for is read from your session and never from this request";
const NO_ACTIVE_ORGANISATION =
  "this session has no active organisation, so there is no company to record a qualification for; register your company or switch to it, then prove again";
const CREDENTIAL_SPOKEN_FOR =
  "that credential has already taken this tender's bidding seat for a different organisation, so it cannot take one here as well";
const SESSION_UNREADABLE =
  "your session could not be read, so no organisation could be resolved and nothing was recorded; that is ours to fix rather than yours, and the proof itself was not used";
/*
 * AND THE TWO THAT STOP A SEAT LANDING ON AN ADDRESS NOBODY CAN SHOW IS THE COMPANY'S.
 *
 * The challenge route refuses these two states as well, which is not redundancy: a wallet link can
 * be revoked in the window between asking for a challenge and presenting a proof, and this is where
 * the claim becomes irreversible. `claimedBy[tenderId][nullifier]` is written once and `revoke`
 * leaves it set, so an address recorded here holds the company's only seat on this tender for good
 * — not even an operator with `QUALIFIER_ROLE` can move it.
 *
 * A LIVE LINK OF THE ORGANISATION'S, WHICH IS WIDER THAN IT USED TO BE AND IS WHY BOTH SENTENCES
 * NAME A COLLEAGUE. The check asked `listMemberWallets`, which row-level security scopes to the
 * asker's own links for anybody who is not an administrator; the live-address index is global, so
 * the one colleague who linked the company Safe was the only person these refusals let through.
 * `bidderAccountType` now asks 0036's organisation-wide scalar.
 *
 * Checked before `precheckChallenge` and before the node, so a refusal costs no round trip and,
 * more importantly, cannot reach `verifyQualificationPresentation`, which consumes the challenge.
 * The presentation the supplier is holding is therefore still good, and both sentences say so.
 */
const BIDDER_LINK_GONE =
  "that address is not a live wallet link of this organisation's — nobody here holds one for it now, neither you nor a colleague — so this tender's seat was not claimed for it: a seat is written against one address and cannot be moved off it afterwards, which makes a wrong address unrecoverable; link that wallet again, from your own account or from the colleague's who revoked it, and prove again, since the challenge you answered has not been spent";
const BIDDER_LINK_UNVERIFIABLE =
  "that address could not be checked against this organisation's wallet links, so nothing was recorded for it; we could not check whether it is linked rather than finding that it is not, and that is ours to fix — the proof you are holding was not used, so it can be presented again";
/*
 * THE SENTENCE SAYS THE PROOF IS SPENT, because it is. `verifyQualificationPresentation` consumes
 * the challenge on success — atomically, and before this function returns — so by the time a
 * binding failure is reported the presentation cannot be submitted again. "Try again" without
 * "prove again" sends a supplier to retry a request that is now guaranteed to fail as a spent
 * challenge, and the component's own "you will need to prove again" line lives on the
 * `not-recorded` branch, which this refusal never reaches.
 */
const BINDING_UNAVAILABLE =
  "the proof was accepted and its challenge is now spent, but this tender's seat could not be reserved for that credential, so nothing was recorded: ask for a new challenge and prove again";

/**
 * Check a proof, and record the qualification for the organisation the session is acting for.
 *
 * THE ORGANISATION IS THE SUBJECT, AND IT COMES FROM THE SESSION. That is the security property of
 * this route. One company gets one bidding seat per tender however many wallets its people hold,
 * which only works while the company cannot be named by the caller: an `orgId` taken from the body
 * would let anybody who can send a POST claim a rival's seat against an address they control. The
 * id used is `tenant.orgId` — the Postgres uuid, not the Clerk `org_…` id — because
 * `qualification_subjects.organization_id` is a `uuid REFERENCES organizations(id)`, so a Clerk id
 * would make the binding row and the nullifier disagree about what identifies an organisation, and
 * because the uuid survives re-pointing at a different Clerk instance, where a changed subject
 * would silently reissue every company's seat.
 *
 * The heavy imports are deferred: `@concordium/web-sdk`'s verifier brings wasm, and loading it on
 * every request to this app rather than on requests to this route is a cost paid for nothing.
 */
export async function POST(request: Request) {
  let body: { tenderId?: unknown; bidder?: unknown; challenge?: unknown; presentation?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "expected a JSON body" }, { status: 400 });
  }
  const { tenderId, bidder, challenge, presentation } = body;
  if (typeof tenderId !== "number" || !Number.isInteger(tenderId) || tenderId < 1) {
    return NextResponse.json({ error: "tenderId must be a positive integer" }, { status: 400 });
  }
  if (typeof bidder !== "string" || !isAddress(bidder)) {
    return NextResponse.json({ error: "bidder must be an EVM address" }, { status: 400 });
  }
  // Recomputed from our own arguments, never read from the challenge row or the caller: the
  // comparison against what was issued is what refuses a proof carried to a different address.
  const purpose = purposeFor(tenderId, bidder);
  if (typeof challenge !== "string" || !/^[0-9a-fA-F]{64}$/.test(challenge)) {
    return NextResponse.json({ error: "challenge must be 32 bytes of hex" }, { status: 400 });
  }
  if (!presentation || typeof presentation !== "object") {
    return NextResponse.json({ error: "presentation is required" }, { status: 400 });
  }

  /*
   * The subject, before the node and before the challenge is even looked up.
   *
   * Same reasoning the cheap checks above get: resolving credentials costs several round trips to a
   * Concordium node, and spending them on a request whose qualification could never be recorded
   * would also report our own refusal as though the node were at fault. There is nothing to verify
   * a proof *for* until the organisation is known.
   *
   * Through `optionalTenant()` rather than `auth()`: it returns null rather than redirecting, which
   * is what a route needs — a redirect thrown here is swallowed — it never throws on a clone with
   * no Clerk keys, and underneath it is `sessionTenant`, the one place a Clerk session becomes the
   * Postgres tenant whose uuid the binding row and the nullifier must agree on.
   */
  const { tenant, signedIn, readable } = await optionalTenant();
  if (!tenant) {
    // A read that failed is not a caller who is signed out: the person may be signed in and able to
    // do nothing about it, and a 400 would also tell whoever is on call that this surface has an
    // authentication problem it does not have. Fails closed either way — there is no organisation,
    // so nothing is recorded — but a 503 and its own sentence put the fault where it belongs.
    if (!readable) {
      return NextResponse.json(
        { ok: false, reason: "session_unreadable", detail: SESSION_UNREADABLE },
        { status: 503 },
      );
    }
    // Two different facts about the world, and the next step differs: sign in, or register a
    // company.
    return NextResponse.json(
      signedIn
        ? { ok: false, reason: "no_active_organisation", detail: NO_ACTIVE_ORGANISATION }
        : { ok: false, reason: "not_signed_in", detail: NOT_SIGNED_IN },
      { status: 400 },
    );
  }

  /*
   * Then the address the seat would be written against, still before the node and still before the
   * challenge is looked at — because this is the one check whose failure cannot be undone later.
   * `bidderAccountType` is the same function the challenge route answers the browser with, so the
   * two endpoints cannot come to disagree about whether an address is the company's.
   */
  const accountType = await bidderAccountType(tenant, bidder);
  if (accountType === "unlinked") {
    return NextResponse.json(
      { ok: false, reason: "bidder_not_linked", detail: BIDDER_LINK_GONE },
      { status: 400 },
    );
  }
  if (accountType === "unknown") {
    // A failed lookup is ours. Fails closed all the same: a seat written for an address we could not
    // check is as permanent as one written for a typo.
    return NextResponse.json(
      { ok: false, reason: "bidder_link_unchecked", detail: BIDDER_LINK_UNVERIFIABLE },
      { status: 503 },
    );
  }

  // The cheap checks first. Resolving credentials costs several round trips to a Concordium node,
  // and spending them on a challenge we were never going to accept would also mean reporting the
  // refusal as though the node were at fault.
  const precheck = await precheckChallenge(store, challenge, purpose);
  if (precheck) {
    return NextResponse.json(
      { ok: false, reason: precheck.reason, detail: precheck.detail },
      { status: 400 },
    );
  }

  const [{ ConcordiumGRPCNodeClient, credentials }, { getPublicData, VerifiablePresentation }] =
    await Promise.all([import("@concordium/web-sdk/nodejs"), import("@concordium/web-sdk")]);
  const client = new ConcordiumGRPCNodeClient(
    process.env.CCD_GRPC_HOST ?? "grpc.testnet.concordium.com",
    Number(process.env.CCD_GRPC_PORT ?? 20000),
    credentials.createSsl(),
  );

  let parsed: ReturnType<typeof VerifiablePresentation.fromString>;
  try {
    parsed = VerifiablePresentation.fromString(JSON.stringify(presentation));
  } catch {
    return NextResponse.json({ error: "that is not a verifiable presentation" }, { status: 400 });
  }

  // Reaching the node and reading the presentation are separate failures and lead to opposite
  // actions: one says try again later, the other says your proof is wrong. `fromString` does not
  // validate, so a malformed presentation surfaces here, and reporting it as a node problem would
  // tell a supplier to wait when they need to fix something.
  let globalContext: Awaited<ReturnType<typeof client.getCryptographicParameters>>;
  try {
    globalContext = await client.getCryptographicParameters();
  } catch (e) {
    console.error("could not reach Concordium", e);
    return NextResponse.json(
      { error: "could not reach Concordium to check the proof" },
      { status: 503 },
    );
  }

  // `fromString` does not check the shape, so this does: without it a presentation carrying no
  // credentials reaches `getPublicData` and fails as a TypeError about reading 'map', which tells
  // a supplier nothing they can act on.
  const carried = (parsed as { verifiableCredential?: unknown }).verifiableCredential;
  if (!Array.isArray(carried) || carried.length === 0) {
    return NextResponse.json(
      { ok: false, reason: "proof_invalid", detail: "the presentation carries no credentials" },
      { status: 400 },
    );
  }

  let credentialData: Awaited<ReturnType<typeof getPublicData>>;
  try {
    credentialData = await getPublicData(client, NETWORK, parsed);
  } catch (e) {
    // The node answered a moment ago, so this is about the presentation: malformed, or naming
    // credentials that do not resolve on this network.
    const detail = e instanceof Error ? e.message : String(e);
    return NextResponse.json(
      { ok: false, reason: "proof_invalid", detail: `could not resolve its credentials: ${detail}` },
      { status: 400 },
    );
  }

  try {
    const result = await verifyQualificationPresentation({
      presentation: parsed,
      globalContext,
      credentials: credentialData,
      requested: QUALIFICATION_STATEMENT,
      challenge,
      purpose,
      store,
    });

    if (!result.ok) {
      // The reason is safe to return and useful: a supplier needs to know whether to try again.
      return NextResponse.json(
        { ok: false, reason: result.reason, detail: result.detail },
        { status: 400 },
      );
    }

    /*
     * The subject is a persistent identifier for a real person's credential, and it is now used for
     * exactly one thing beyond the verification that produced it: `credentialDigest`. Then it is
     * discarded. It no longer goes to the agent — the agent is sent the organisation — and it never
     * goes into a row, a log line, an error or the response. The browser never needed it.
     */
    const subject = result.subjects[0];
    if (!subject) {
      return NextResponse.json(
        { ok: false, reason: "proof_invalid", detail: "the proof named no credential holder" },
        { status: 400 },
      );
    }

    /*
     * One credential backs one organisation's seat on one tender, which is the mirror image of the
     * rule above it: the organisation nullifier stops two employees taking two seats for one
     * company, and this stops one person taking a seat for two companies on the same tender.
     *
     * Per tender, so a person who changes employer qualifies for the new company on a later tender.
     * What is stored is the digest and never the DID, and nothing thrown from here can carry one:
     * `credentialDigest` fails only about its environment variable, and `bindCredentialToOrg` is
     * handed the digest, so the log line below is safe.
     */
    let binding: Awaited<ReturnType<typeof bindCredentialToOrg>>;
    try {
      binding = await bindCredentialToOrg(
        tenant.userId,
        tenant.orgId,
        credentialDigest(subject),
        tenderId,
      );
    } catch (e) {
      console.error("could not bind a credential to an organisation", e);
      return NextResponse.json(
        { ok: false, reason: "binding_unavailable", detail: BINDING_UNAVAILABLE },
        { status: 503 },
      );
    }
    // A conflict is this credential holding the seat for SOMEBODY ELSE, and the refusal says the
    // seat is not available without saying whose it is: on a sealed tender, "a rival has already
    // qualified with this credential" is bid intelligence. `"already-bound-here"` is the opposite
    // case — this organisation's own seat, a second wallet or a double click — and falls through,
    // because it is not an error.
    if (typeof binding === "object" && binding.conflict) {
      return NextResponse.json(
        { ok: false, reason: "credential_bound_elsewhere", detail: CREDENTIAL_SPOKEN_FOR },
        { status: 400 },
      );
    }

    // Accepted from here on. Whatever happens next is about recording, not about the supplier.
    const qualification = await recordQualification({
      subject: tenant.orgId,
      subjectKind: "organisation",
      bidder,
      tenderId,
    });
    return NextResponse.json({ ok: true, qualification });
  } catch (e) {
    console.error("concordium verification could not complete", e);
    return NextResponse.json({ error: "could not reach Concordium to check the proof" }, {
      status: 503,
    });
  }
}
