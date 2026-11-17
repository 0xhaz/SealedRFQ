/**
 * The join between a verified proof and a recorded qualification, and the properties a wrong edit
 * would silently lose.
 *
 * FOUR PROPERTIES, and the first is the security property of the whole surface:
 *
 *   1. The organisation a qualification is recorded for comes from the SESSION. A request body
 *      cannot name it, so a competitor cannot claim another company's one seat on a tender against
 *      an address they control. Both routes refuse a session that cannot support a seat, and the
 *      verify route refuses before the Concordium node is touched.
 *   2. One credential backs one organisation's seat per tender. Another organisation's binding is a
 *      refusal; this organisation's own binding is idempotent and not an error. Those are different
 *      facts about the world and they get different sentences.
 *   3. A proof obtained for one address is refused for another (`wrong_purpose`), which predates
 *      this change and has to survive it.
 *   4. The agent is sent the organisation id as the subject and `"organisation"` as the kind, and
 *      never the credential DID.
 *
 * EVERY REFUSAL IS ASSERTED AS A LITERAL STRING, written out here rather than imported. An imported
 * constant only proves the module agrees with itself: this plan has already shipped one guard whose
 * sentence was byte-identical to the layer underneath it, which made the two indistinguishable to
 * any test. If a sentence below is edited, this file must be edited too, deliberately.
 *
 * WHAT IS MOCKED AND WHY. The challenge store is the in-memory one from the concordium package, so
 * the route handlers run unmodified and the purpose comparison under test is the real one.
 * `verifyQualificationPresentation` is mocked (the rest of that module is real, including
 * `precheckChallenge`) because a genuine presentation needs a wallet and a live node; the node
 * client and `getPublicData` are mocked for the same reason, and the node client is a constructor
 * spy so a test can assert that a refusal cost no round trip. Clerk and the two database accessors
 * are mocked: nothing here touches Postgres.
 */
import { InMemoryChallengeStore } from "@sealedrfq/concordium";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = new InMemoryChallengeStore();
const authMock = vi.hoisted(() => vi.fn());
const upsertUser = vi.hoisted(() => vi.fn());
const upsertOrganization = vi.hoisted(() => vi.fn());
const bindCredentialToOrg = vi.hoisted(() => vi.fn());
const orgLiveWalletKind = vi.hoisted(() => vi.fn());
const verifyQualificationPresentation = vi.hoisted(() => vi.fn());
const getPublicData = vi.hoisted(() => vi.fn());
/** A constructor, so `new` in the route produces something with the one method it calls. */
const nodeClient = vi.hoisted(() =>
  vi.fn(function () {
    return { getCryptographicParameters: async () => ({}) };
  }),
);

vi.mock("@clerk/nextjs/server", () => ({ auth: authMock }));
/**
 * `QualificationBindingError` IS THE REAL CLASS AND NOT A STAND-IN, which is the one thing this
 * mock cannot fake. The route tells a binding refusal from a raw driver failure with `instanceof`,
 * and a hand-written class here would make that check pass against something the binding layer
 * never raises — so the test would prove the route recognises the test's own class. `importOriginal`
 * costs nothing: the module builds a `pg.Pool` at import, which opens no connection, and nothing
 * else in it runs.
 */
vi.mock("@sealedrfq/db", async (importOriginal) => ({
  PostgresChallengeStore: class {
    constructor() {
      return store;
    }
  },
  QualificationBindingError: (await importOriginal<typeof import("@sealedrfq/db")>())
    .QualificationBindingError,
  bindCredentialToOrg,
  orgLiveWalletKind,
}));
vi.mock("@sealedrfq/db/identity", () => ({ upsertUser, upsertOrganization }));
vi.mock("@sealedrfq/concordium/presentation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sealedrfq/concordium/presentation")>()),
  verifyQualificationPresentation,
}));
vi.mock("@concordium/web-sdk/nodejs", () => ({
  ConcordiumGRPCNodeClient: nodeClient,
  credentials: { createSsl: () => ({}) },
}));
vi.mock("@concordium/web-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@concordium/web-sdk")>()),
  getPublicData,
  // The real one validates, and a fixture that survives it needs a wallet. The route's own shape
  // check on `verifiableCredential` still runs against what this returns.
  VerifiablePresentation: { fromString: (s: string) => JSON.parse(s) },
}));

import { CHAIN_ID } from "@/lib/chain";
import { precheckChallenge } from "@sealedrfq/concordium/presentation";
import { QualificationBindingError } from "@sealedrfq/db";
import { recordQualification } from "../lib/agent";
import { purposeFor } from "../lib/v2/qualification";
import { bodyOrNull, refusalFrom, refusalIn } from "../lib/v2/refusal";

const A = "0x52908400098527886E0F7030069857D2E4169EE7";
const B = "0x000000000000000000000000000000000000dEaD";
/** Clerk's ids, and the uuids the upserts turn them into. The nullifier subject is the uuid. */
const CLERK_USER = "user_31aBc";
const CLERK_ORG = "org_31xYz";
const USER_UUID = "11111111-1111-4111-8111-111111111111";
const ORG_UUID = "22222222-2222-4222-8222-222222222222";
/** Another company's id, which a request body is not allowed to make this app act for. */
const RIVAL_UUID = "99999999-9999-4999-8999-999999999999";
const DID = "did:ccd:testnet:cred:a1b2c3d4e5f6";
/** Enough to satisfy the route's own shape check; the parser is mocked. */
const PRESENTATION = { verifiableCredential: [{ id: "urn:x" }] };
const ANY_CHALLENGE = "ab".repeat(32);

const post = (body: unknown) =>
  new Request("http://localhost/api", { method: "POST", body: JSON.stringify(body) });

const routes = async () => ({
  challenge: (await import("../app/api/concordium/challenge/route")).POST,
  verify: (await import("../app/api/concordium/verify/route")).POST,
});

/**
 * Which addresses this organisation holds a live link for, and what kind each is.
 *
 * Stands in for `app.org_live_wallet_kind` (0036), whose answer is NOT this organisation's list but
 * one value about one address the caller named — which is why the mock is a lookup rather than an
 * array. WHOSE link it is does not appear, deliberately: a colleague's link answers for everybody
 * at the company, and that is the fix this mock is the web half of.
 *
 * Addresses are folded here because the function folds them: 0011 stores `eip155` addresses
 * lowercase, so a checksummed spelling is the same address.
 *
 * AND THE MOCK IS WHY THE DEFECT SURVIVED, so it is worth naming what holds it honest. The guard
 * used to ask `listMemberWallets`, this file mocked it, and no test here could see that
 * row-level security scoped the real read to the asker's own links. The organisation scoping is
 * therefore proved against a real Postgres in `packages/db/test/orgWallet.test.ts` — including the
 * case a colleague linked the Safe — and this file is left to prove what the routes DO with the
 * answer.
 */
const linked = (...entries: [string, "eoa" | "contract"][]) => {
  const kinds = new Map(entries.map(([address, kind]) => [address.toLowerCase(), kind]));
  orgLiveWalletKind.mockImplementation(
    async (_user: string, _org: string, wallet: { address: string }) =>
      kinds.get(wallet.address.toLowerCase()) ?? null,
  );
};

/** The agent's answer to `POST /qualifications`, and the body it was asked with. */
const agentReplies = (status: number, body: unknown) => {
  const f = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", f);
  return () => JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
};

const env = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  process.env = { ...env, AGENT_API_TOKEN: "t0ken", QUALIFICATION_BINDING_SECRET: "k".repeat(64) };
  authMock.mockResolvedValue({ userId: CLERK_USER, orgId: CLERK_ORG, orgSlug: "acme" });
  upsertUser.mockResolvedValue(USER_UUID);
  upsertOrganization.mockResolvedValue(ORG_UUID);
  bindCredentialToOrg.mockResolvedValue("bound");
  /*
   * BOTH TEST ADDRESSES ARE LINKED SAFES BY DEFAULT, because an unlinked bidder is now refused by
   * both routes — a seat claimed for an address nobody can show is the company's is permanent, so
   * failing closed is the only safe answer. Every test about something else therefore needs a
   * linked address, and the tests about the refusal name an address that is deliberately absent.
   */
  linked([A, "contract"], [B, "contract"]);
  verifyQualificationPresentation.mockResolvedValue({ ok: true, subjects: [DID] });
  getPublicData.mockResolvedValue([{}]);
});

afterEach(() => {
  process.env = { ...env };
  vi.unstubAllGlobals();
});

describe("the prove action is gated on the session, not on the request body", () => {
  it("refuses a signed-in user with no active organisation before touching the node", async () => {
    authMock.mockResolvedValue({ userId: CLERK_USER, orgId: null, orgSlug: null });
    const { verify } = await routes();

    // A challenge that was never issued, deliberately: if this refusal came after
    // `precheckChallenge` the answer would be `not_found` instead, so the reason below is also an
    // assertion about the order of the checks.
    const response = await verify(
      post({ tenderId: 7, bidder: A, challenge: ANY_CHALLENGE, presentation: PRESENTATION }),
    );
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.reason).toBe("no_active_organisation");
    expect(body.detail).toBe(
      "this session has no active organisation, so there is no company to record a qualification for; register your company or switch to it, then prove again",
    );
    // The next step is named, and it is registration rather than signing in again.
    expect(body.detail).toMatch(/register your company/);
    // No node round trip was spent on a request we were always going to refuse.
    expect(nodeClient).not.toHaveBeenCalled();
    expect(getPublicData).not.toHaveBeenCalled();
    expect(verifyQualificationPresentation).not.toHaveBeenCalled();
    // And nothing was written on behalf of a session that has no organisation.
    expect(upsertOrganization).not.toHaveBeenCalled();
  });

  it("refuses a visitor with no session at all, naming sign-in rather than registration", async () => {
    authMock.mockResolvedValue({ userId: null, orgId: null, orgSlug: null });
    const { verify } = await routes();

    const body = await (
      await verify(
        post({ tenderId: 7, bidder: A, challenge: ANY_CHALLENGE, presentation: PRESENTATION }),
      )
    ).json();
    expect(body.reason).toBe("not_signed_in");
    expect(body.detail).toBe(
      "sign in before proving: the organisation a qualification is recorded for is read from your session and never from this request",
    );
    expect(nodeClient).not.toHaveBeenCalled();
  });

  it("refuses the same two states on the challenge route, in its own words", async () => {
    const { challenge } = await routes();

    authMock.mockResolvedValue({ userId: null, orgId: null, orgSlug: null });
    const out = await (await challenge(post({ tenderId: 7, bidder: A }))).json();
    expect(out.reason).toBe("not_signed_in");
    expect(out.detail).toBe(
      "sign in before asking for a challenge: a proof is made on behalf of a company, and which company that is comes from your session",
    );

    authMock.mockResolvedValue({ userId: CLERK_USER, orgId: null, orgSlug: null });
    const noOrg = await challenge(post({ tenderId: 7, bidder: A }));
    expect(noOrg.status).toBe(400);
    const body = await noOrg.json();
    expect(body.reason).toBe("no_active_organisation");
    expect(body.detail).toBe(
      "no organisation is active on this session, so a proof answering this challenge could not be recorded for any company; register your company or switch to it first",
    );
    // Nothing to answer with: a refused request must not mint a challenge.
    expect(body.challenge).toBeUndefined();
  });

  it("refuses rather than raising when the session cannot be read, and does not call it signing in", async () => {
    // `proxy.ts` serves every public route without `clerkMiddleware` on a clone with no Clerk keys,
    // and `auth()` raises when it cannot tell that the middleware ran; a Postgres outage lands in
    // the same place, because the read upserts. A 500 would break the keyless promise, and a
    // "sign in" refusal would be wrong twice: the person may be signed in and able to do nothing
    // about it, and whoever is on call would be sent after an authentication fault that is not
    // there. 503, its own reason, and still nothing recorded.
    authMock.mockRejectedValue(new Error("auth() was called but Clerk cannot detect usage of clerkMiddleware"));
    const { challenge, verify } = await routes();

    const issued = await challenge(post({ tenderId: 7, bidder: A }));
    expect(issued.status).toBe(503);
    const issuedBody = await issued.json();
    expect(issuedBody.reason).toBe("session_unreadable");
    expect(issuedBody.detail).toBe(
      "your session could not be read, so no challenge was issued; that is ours to fix rather than yours, and nothing you hold has been used",
    );
    expect(issuedBody.challenge).toBeUndefined();

    const proven = await verify(
      post({ tenderId: 7, bidder: A, challenge: ANY_CHALLENGE, presentation: PRESENTATION }),
    );
    expect(proven.status).toBe(503);
    const provenBody = await proven.json();
    expect(provenBody.reason).toBe("session_unreadable");
    expect(provenBody.detail).toBe(
      "your session could not be read, so no organisation could be resolved and nothing was recorded; that is ours to fix rather than yours, and the proof itself was not used",
    );
    // Fails closed: no node round trip, no binding, no agent call.
    expect(nodeClient).not.toHaveBeenCalled();
    expect(bindCredentialToOrg).not.toHaveBeenCalled();
  });
});

describe("a proof is bound to the address it was asked for", () => {
  it("is refused as wrong_purpose when submitted for another address, and the challenge survives", async () => {
    const { challenge, verify } = await routes();

    const issued = await (await challenge(post({ tenderId: 7, bidder: A }))).json();
    const presented = (bidder: string) =>
      verify(post({ tenderId: 7, bidder, challenge: issued.challenge, presentation: {} }));

    const wrong = await presented(B);
    expect(wrong.status).toBe(400);
    const body = await wrong.json();
    expect(body.ok).toBe(false);
    expect(body.reason).toBe("wrong_purpose");

    // Same address in another casing passes the purpose check. Asserted on the check itself, not
    // through the route, because the route's next step is a live Concordium node.
    expect(await precheckChallenge(store, issued.challenge, purposeFor(7, A.toLowerCase()))).toBeUndefined();
    // A refusal does not spend the challenge.
    expect(await store.peek(issued.challenge)).toBeDefined();
  });
});

describe("one credential, one organisation's seat per tender", () => {
  /** Issue a challenge for this session and present a proof against it. */
  async function prove(tenderId = 7, bidder = A) {
    const { challenge, verify } = await routes();
    const issued = await (await challenge(post({ tenderId, bidder }))).json();
    return verify(
      post({ tenderId, bidder, challenge: issued.challenge, presentation: PRESENTATION }),
    );
  }

  it("records the organisation as the subject, and never sends the credential", async () => {
    const asked = agentReplies(200, { status: "recorded", tx: "0xabc" });
    const response = await prove();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      qualification: { status: "recorded", tx: "0xabc" },
    });

    // The Postgres uuid, which is what `qualification_subjects.organization_id` references — not
    // the Clerk id, which would make the binding row and the nullifier disagree about what
    // identifies an organisation.
    const sent = asked();
    expect(sent.subject).toBe(ORG_UUID);
    expect(sent.subjectKind).toBe("organisation");
    expect(sent.tenderId).toBe(7);
    expect(JSON.stringify(sent)).not.toContain(DID);
    expect(JSON.stringify(sent)).not.toContain(CLERK_ORG);

    // The binding is per tender, by the acting session, over a digest and never the DID.
    const [userId, orgId, digest, tender] = bindCredentialToOrg.mock.calls[0];
    expect([userId, orgId, tender]).toEqual([USER_UUID, ORG_UUID, 7]);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toContain(DID);
  });

  it("ignores an organisation named in the request body, and credits the session's", async () => {
    // THE SECURITY PROPERTY OF THIS WHOLE TASK, asserted rather than inferred. A body-supplied
    // organisation is what would let a competitor claim another company's one seat on a tender
    // against an address they control, so the test sends every spelling a future reader might
    // plausibly add a handler for, and insists the binding row and the nullifier both credit the
    // session's organisation.
    const asked = agentReplies(200, { status: "recorded", tx: "0xabc" });
    const { challenge, verify } = await routes();
    const issued = await (await challenge(post({ tenderId: 7, bidder: A }))).json();
    const response = await verify(
      post({
        tenderId: 7,
        bidder: A,
        challenge: issued.challenge,
        presentation: PRESENTATION,
        orgId: RIVAL_UUID,
        organizationId: RIVAL_UUID,
        organisationId: RIVAL_UUID,
        subject: RIVAL_UUID,
        subjectKind: "credential",
        tenant: { userId: RIVAL_UUID, orgId: RIVAL_UUID },
      }),
    );
    expect(response.status).toBe(200);

    expect(bindCredentialToOrg.mock.calls[0][1]).toBe(ORG_UUID);
    const sent = asked();
    expect(sent.subject).toBe(ORG_UUID);
    expect(sent.subjectKind).toBe("organisation");
    expect(JSON.stringify(sent)).not.toContain(RIVAL_UUID);
    expect(JSON.stringify(bindCredentialToOrg.mock.calls)).not.toContain(RIVAL_UUID);
  });

  it("refuses a credential already bound to another organisation, without saying whose", async () => {
    bindCredentialToOrg.mockResolvedValue({ conflict: true });
    const asked = agentReplies(200, { status: "recorded", tx: "0xabc" });

    const response = await prove();
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.reason).toBe("credential_bound_elsewhere");
    expect(body.detail).toBe(
      "that credential has already taken this tender's bidding seat for a different organisation, so it cannot take one here as well",
    );
    // Nothing was recorded, and nothing identifies the organisation that holds the seat: on a
    // sealed tender, "a rival has qualified with this credential" is bid intelligence.
    expect(() => asked()).toThrow();
    expect(JSON.stringify(body)).not.toContain(ORG_UUID);
  });

  it("treats this organisation's own existing binding as its own seat, not as a refusal", async () => {
    bindCredentialToOrg.mockResolvedValue("already-bound-here");
    const asked = agentReplies(200, { status: "recorded", tx: "0xdef" });

    const response = await prove();
    expect(response.status).toBe(200);
    expect((await response.json()).qualification).toEqual({ status: "recorded", tx: "0xdef" });
    // The agent was asked, which is what makes this idempotent rather than an error.
    expect(asked().subjectKind).toBe("organisation");
  });

  it("refuses a second wallet from the same organisation on the same tender as the seat being taken", async () => {
    // The nullifier's subject is the organisation, so the second wallet in one company finds the
    // seat spent. The sentence is about the company's own seat and is not the credential conflict
    // above: a test that could not tell those two apart would not be testing anything.
    agentReplies(409, { status: "nullifier-used", claimedBy: "0x1", nullifier: "0x2" });

    const body = await (await prove()).json();
    expect(body.ok).toBe(true);
    expect(body.qualification).toEqual({
      status: "not-recorded",
      reason: "nullifier-used",
      detail: "your organisation already holds this tender's bidding seat, taken with another wallet",
    });
    expect(body.qualification.detail).not.toBe(
      "that credential has already taken this tender's bidding seat for a different organisation, so it cannot take one here as well",
    );
  });

  /*
   * WHAT A BINDING FAILURE SAYS, AND THE THREE ANSWERS ARE NOT ONE ANSWER.
   *
   * This route used to catch everything `bindCredentialToOrg` raises — five distinct named
   * sentences — and answer with a single one about asking for a new challenge. The case that is
   * actually reachable in production is `"no-seat"`: the INSERT policy finds no `memberships` row,
   * and `memberships` is written only by the Clerk webhook (0009), so a company registered moments
   * ago lands here. That supplier spent an unrepeatable presentation and was told to go and spend
   * another one on a request guaranteed to fail the same way.
   *
   * These three tests therefore pin the OPPOSITE of the old one: the no-seat case gets its own
   * sentence about waiting, the other four are propagated as the binding layer wrote them, and only
   * a failure that is not a `QualificationBindingError` at all keeps the old words. Each sentence is
   * written out as a literal and each is asserted NOT to be either of the others, because a test
   * that could not tell these three apart is the test that let the flattening ship.
   */
  it("tells a brand-new organisation to wait and reload, not to prove again", async () => {
    // The sentence the binding layer raises for 42501, which this route must NOT pass on: it names
    // the row and gives no next step, and the real cause is a projection a second behind.
    bindCredentialToOrg.mockRejectedValue(
      new QualificationBindingError(
        "that organisation is not the one you are acting for, so no qualification can be recorded against it",
        "no-seat",
      ),
    );
    const asked = agentReplies(200, { status: "recorded", tx: "0xabc" });

    const response = await prove();
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.reason).toBe("membership_not_ready");
    expect(body.detail).toBe(
      "the proof was accepted and its challenge is spent, but your company's workspace here is still being set up — the membership record this seat is written against has not reached our database yet — so nothing was recorded: there is nothing wrong with your credential and nothing you can do from your wallet, so wait a few seconds and reload this page before starting over",
    );
    // The advice is the point of this test: wait and reload, and NOT the old instruction, which
    // sent a supplier to spend a second credential on a request that would fail identically.
    expect(body.detail).toMatch(/wait a few seconds and reload/);
    expect(body.detail).not.toContain("ask for a new challenge and prove again");
    // And it is not the binding layer's own words either: propagating those would have given a
    // supplier a sentence about an organisation they are in fact acting for.
    expect(body.detail).not.toContain("not the one you are acting for");
    expect(() => asked()).toThrow();
  });

  it("propagates the binding layer's other sentences instead of flattening them", async () => {
    // A malformed digest and a missing membership are a bug of ours and a wait of theirs. One
    // sentence for both is how the two became the same line in the log.
    bindCredentialToOrg.mockRejectedValue(
      new QualificationBindingError(
        "that is not a credential digest (64 lowercase hex characters)",
        "bad-digest",
      ),
    );
    const asked = agentReplies(200, { status: "recorded", tx: "0xabc" });

    const response = await prove();
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.reason).toBe("binding_refused");
    expect(body.detail).toBe("that is not a credential digest (64 lowercase hex characters)");
    expect(body.detail).not.toContain("ask for a new challenge and prove again");
    expect(body.detail).not.toContain("wait a few seconds and reload");
    expect(() => asked()).toThrow();
  });

  it("keeps the spent-challenge sentence for a failure the binding layer did not name", async () => {
    // A raw driver or network failure. Its message is not a supplier's to read, so this is the one
    // case the old sentence still covers — and it is still true of it.
    bindCredentialToOrg.mockRejectedValue(new Error("connection terminated unexpectedly"));
    const asked = agentReplies(200, { status: "recorded", tx: "0xabc" });

    const response = await prove();
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.reason).toBe("binding_unavailable");
    expect(body.detail).toBe(
      "the proof was accepted and its challenge is now spent, but this tender's seat could not be reserved for that credential, so nothing was recorded: ask for a new challenge and prove again",
    );
    // The challenge is consumed inside the verification, so "try again" without "prove again" would
    // send a supplier to retry a request that can now only fail as a spent challenge.
    expect(body.detail).toMatch(/prove again/);
    // And the driver's own words are not shown to a supplier.
    expect(JSON.stringify(body)).not.toContain("connection terminated");
    expect(() => asked()).toThrow();
  });
});

/**
 * THE SECRET THAT BINDS A CREDENTIAL TO A COMPANY IS CHECKED BEFORE ANYTHING IS SPENT.
 *
 * `QUALIFICATION_BINDING_SECRET` was read only inside `credentialDigest`, which the route calls
 * after `verifyQualificationPresentation` has consumed the challenge. A deployment that never set
 * it therefore burned every presentation it was given, answered each with a sentence about this
 * tender's seat, and reported the misconfiguration nowhere at all.
 *
 * So the properties are: refused, named as ours, and — the one that matters — the presentation is
 * still good afterwards. That last one is asserted by what did NOT happen: the verifier was never
 * called, so the challenge row is untouched and the same proof can be presented again once an
 * operator has fixed the environment.
 */
describe("a missing binding secret is our misconfiguration, refused before a proof is spent", () => {
  const prove = async (tenderId = 7, bidder = A) => {
    const { challenge, verify } = await routes();
    const issued = await (await challenge(post({ tenderId, bidder }))).json();
    return verify(
      post({ tenderId, bidder, challenge: issued.challenge, presentation: PRESENTATION }),
    );
  };

  it("refuses with its own sentence, without verifying or consuming the challenge", async () => {
    delete process.env.QUALIFICATION_BINDING_SECRET;
    const asked = agentReplies(200, { status: "recorded", tx: "0xabc" });

    const response = await prove();
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.reason).toBe("binding_misconfigured");
    expect(body.detail).toBe(
      "this installation cannot record qualifications right now: the secret it binds a credential to a company with is missing or too short, which is our misconfiguration and nothing to do with you or your credential — no proof was checked and the presentation you are holding has not been used, so it will still work once an operator here has fixed the deployment",
    );
    // Nothing was spent: no verification, no node, no binding, no agent. The supplier can present
    // the same proof again, which is what the sentence promises them.
    expect(verifyQualificationPresentation).not.toHaveBeenCalled();
    expect(nodeClient).not.toHaveBeenCalled();
    expect(bindCredentialToOrg).not.toHaveBeenCalled();
    expect(() => asked()).toThrow();
  });

  it("refuses a secret that is present but too short to be one", async () => {
    // The floor is on decoded bytes, and 31 characters of a non-hex value is 31 bytes. A short
    // secret is as unusable as none, and it is the failure an operator is most likely to create.
    process.env.QUALIFICATION_BINDING_SECRET = "x".repeat(31);
    const response = await prove();
    expect((await response.json()).reason).toBe("binding_misconfigured");
    expect(verifyQualificationPresentation).not.toHaveBeenCalled();
  });

  it("does not refuse a usable one, which is what keeps the check from being a block", async () => {
    // The guard must be about the secret and not about the request: with a usable secret the same
    // call records, so a green suite above is not the guard quietly refusing everything.
    process.env.QUALIFICATION_BINDING_SECRET = "0123456789abcdef".repeat(4);
    agentReplies(200, { status: "recorded", tx: "0xabc" });
    expect((await prove()).status).toBe(200);
  });
});

/**
 * THE BIDDER ADDRESS MUST BE A LIVE WALLET LINK OF THE ACTING ORGANISATION'S, and the refusal is a
 * refusal rather than a warning.
 *
 * The qualifier writes `claimedBy[tenderId][nullifier] = bidder` and the nullifier's subject is now
 * the organisation, so it is the same value for every attempt that company makes on that tender. A
 * checksum-valid typo therefore parks the company's only seat on an address nobody holds: `revoke`
 * deletes the qualification and leaves `claimedBy` set, so the seat cannot be freed by the supplier
 * or by an operator holding `QUALIFIER_ROLE`. A warning can be clicked through; this cannot be
 * undone. Both routes refuse — the challenge route so no wallet prompt is ever spent on a proof
 * that could not be recorded, the verify route because a link can be revoked in between and that
 * is where the write happens.
 *
 * FOUR SENTENCES, FOUR LITERALS. `"unlinked"` is a fact about the address and `"unknown"` is a fact
 * about us, and the two routes do not share words for either: a supplier told their wallet is not
 * linked when the truth is that we could not check goes off to re-link a wallet that was linked all
 * along, and nobody goes to look at our database.
 */
describe("an unlinked bidder address is refused rather than warned about", () => {
  /**
   * An address with no link at all, so neither route can vouch for it. All lowercase, which is
   * checksum-valid in viem's eyes — the point of the refusal is that a wrong address can be
   * perfectly well formed.
   */
  const STRANGER = "0x00000000000000000000000000000000000dec4f";

  const issue = async (bidder = A) => {
    const { challenge } = await routes();
    return challenge(post({ tenderId: 7, bidder }));
  };

  it("names a linked Safe as a contract, before any proof is made", async () => {
    // Lowercased in the row, checksummed in the request: one address.
    linked([A.toLowerCase(), "contract"]);
    const issued = await (await issue()).json();
    expect(issued.bidderAccountType).toBe("contract");
    expect(issued.challenge).toMatch(/^[0-9a-f]{64}$/);

    /*
     * WHAT THE LOOKUP WAS ASKED, which is the correction itself and not a detail of the mock. The
     * question is put about the SESSION'S ORGANISATION — not the asker — and about the chain a bid
     * is made on, in the namespace links are created with. A user-scoped question answered the
     * wrong thing for every colleague of whoever linked the company Safe, and `orgLiveWalletKind`
     * is only organisation-scoped if it is handed the organisation.
     */
    expect(orgLiveWalletKind).toHaveBeenCalledWith(USER_UUID, ORG_UUID, {
      chainNamespace: "eip155",
      chainId: CHAIN_ID,
      address: A,
    });
  });

  it("names a linked ordinary key as an eoa, and still issues a challenge for it", async () => {
    // A linked EOA is warned about, not refused: it is the company's wallet, and the warning is
    // that the seat binds to a personal key. Refusing it would be refusing a custody choice we
    // only recommend against.
    linked([A, "eoa"]);
    const issued = await (await issue()).json();
    expect(issued.bidderAccountType).toBe("eoa");
    expect(issued.challenge).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses to issue a challenge for an address this organisation has no live link for", async () => {
    const refused = await issue(STRANGER);
    expect(refused.status).toBe(400);
    const body = await refused.json();
    expect(body.ok).toBe(false);
    expect(body.reason).toBe("bidder_not_linked");
    expect(body.detail).toBe(
      "that address is not a live wallet link of your organisation — nobody there has linked it, neither you nor a colleague — so no challenge was issued for it: a tender's seat is recorded against the address that claims it and can never be moved off it. Link that wallet from your own account and ask again; if linking is refused because the address is already linked to another account, that account has to revoke its link first, because only one live link exists per address",
    );
    // Nothing to take to a wallet: the whole point of refusing here is that the prompt is not spent.
    expect(body.challenge).toBeUndefined();
    expect(body.bidderAccountType).toBeUndefined();
  });

  it("refuses a failed link lookup as ours, without telling the supplier their wallet is unlinked", async () => {
    orgLiveWalletKind.mockRejectedValue(new Error("no connection"));
    const refused = await issue();
    // 503, because a seat written for an address we could not check is as permanent as one written
    // for a typo — but the fault is ours and the status says so.
    expect(refused.status).toBe(503);
    const body = await refused.json();
    expect(body.reason).toBe("bidder_link_unchecked");
    expect(body.detail).toBe(
      "that address could not be checked against your organisation's wallet links, so no challenge was issued; this is not us saying that address is unlinked — we could not check at all — and it is ours to fix rather than yours",
    );
    expect(body.challenge).toBeUndefined();
    // The two facts are not the same fact, and the sentence must not claim the stronger one.
    expect(body.detail).not.toBe(
      "that address is not a live wallet link of your organisation — nobody there has linked it, neither you nor a colleague — so no challenge was issued for it: a tender's seat is recorded against the address that claims it and can never be moved off it. Link that wallet from your own account and ask again; if linking is refused because the address is already linked to another account, that account has to revoke its link first, because only one live link exists per address",
    );
    expect(body.detail).toMatch(/could not check/);
  });

  it("refuses at verify too, because a link can be revoked after the challenge was issued", async () => {
    const { challenge, verify } = await routes();
    // Linked when the challenge is asked for, gone by the time the proof arrives.
    const issued = await (await challenge(post({ tenderId: 7, bidder: A }))).json();
    expect(issued.challenge).toMatch(/^[0-9a-f]{64}$/);
    linked([B, "contract"]);

    const refused = await verify(
      post({ tenderId: 7, bidder: A, challenge: issued.challenge, presentation: PRESENTATION }),
    );
    expect(refused.status).toBe(400);
    const body = await refused.json();
    expect(body.reason).toBe("bidder_not_linked");
    expect(body.detail).toBe(
      "that address is not a live wallet link of this organisation's — nobody here holds one for it now, neither you nor a colleague — so this tender's seat was not claimed for it: a seat is written against one address and cannot be moved off it afterwards, which makes a wrong address unrecoverable; link that wallet again, from your own account or from the colleague's who revoked it, and prove again, since the challenge you answered has not been spent",
    );
    // Its own words, not the challenge route's, so a test of one cannot pass against the other.
    expect(body.detail).not.toBe(
      "that address is not a live wallet link of your organisation — nobody there has linked it, neither you nor a colleague — so no challenge was issued for it: a tender's seat is recorded against the address that claims it and can never be moved off it. Link that wallet from your own account and ask again; if linking is refused because the address is already linked to another account, that account has to revoke its link first, because only one live link exists per address",
    );
    // Refused before anything irreversible: no node round trip, no verification — which is what
    // spends the challenge — no binding row, and no agent call.
    expect(nodeClient).not.toHaveBeenCalled();
    expect(verifyQualificationPresentation).not.toHaveBeenCalled();
    expect(bindCredentialToOrg).not.toHaveBeenCalled();
    expect(await store.peek(issued.challenge)).toBeDefined();
  });

  it("refuses a failed lookup at verify as ours, and says the proof was not spent", async () => {
    const { challenge, verify } = await routes();
    const issued = await (await challenge(post({ tenderId: 7, bidder: A }))).json();
    orgLiveWalletKind.mockRejectedValue(new Error("no connection"));

    const refused = await verify(
      post({ tenderId: 7, bidder: A, challenge: issued.challenge, presentation: PRESENTATION }),
    );
    expect(refused.status).toBe(503);
    const body = await refused.json();
    expect(body.reason).toBe("bidder_link_unchecked");
    expect(body.detail).toBe(
      "that address could not be checked against this organisation's wallet links, so nothing was recorded for it; we could not check whether it is linked rather than finding that it is not, and that is ours to fix — the proof you are holding was not used, so it can be presented again",
    );
    expect(body.detail).not.toBe(
      "that address could not be checked against your organisation's wallet links, so no challenge was issued; this is not us saying that address is unlinked — we could not check at all — and it is ours to fix rather than yours",
    );
    expect(verifyQualificationPresentation).not.toHaveBeenCalled();
    expect(await store.peek(issued.challenge)).toBeDefined();
  });
});

describe("the sentence the screen shows for a refusal", () => {
  /*
   * `ProveQualification` reads the challenge call's refusal through `refusalFrom` and the verify
   * call's through `refusalIn`. It used to read `.error` on the first, which exists only on the
   * shape refusals — so the session refusals, whose whole job is to name the next step, arrived at
   * the one screen a human reads as "could not get a challenge". These feed the reader the routes'
   * own responses, so a route that changes the shape of a refusal fails here rather than silently
   * going mute.
   */
  it("shows the session refusal that names the next step, not the generic fallback", async () => {
    const { challenge } = await routes();

    authMock.mockResolvedValue({ userId: CLERK_USER, orgId: null, orgSlug: null });
    expect(await refusalFrom(await challenge(post({ tenderId: 7, bidder: A })), "could not get a challenge")).toBe(
      "no organisation is active on this session, so a proof answering this challenge could not be recorded for any company; register your company or switch to it first",
    );

    authMock.mockResolvedValue({ userId: null, orgId: null, orgSlug: null });
    expect(await refusalFrom(await challenge(post({ tenderId: 7, bidder: A })), "could not get a challenge")).toBe(
      "sign in before asking for a challenge: a proof is made on behalf of a company, and which company that is comes from your session",
    );
  });

  it("still shows a shape refusal, which arrives in the other field", async () => {
    const { challenge, verify } = await routes();
    expect(await refusalFrom(await challenge(post({ tenderId: 0, bidder: A })), "fallback")).toBe(
      "tenderId must be a positive integer",
    );
    expect(
      await refusalFrom(
        await verify(post({ tenderId: 7, bidder: A, challenge: "nope", presentation: PRESENTATION })),
        "fallback",
      ),
    ).toBe("challenge must be 32 bytes of hex");
  });

  it("shows the verify route's own refusals from the parsed body", async () => {
    const { challenge, verify } = await routes();
    bindCredentialToOrg.mockResolvedValue({ conflict: true });
    const issued = await (await challenge(post({ tenderId: 7, bidder: A }))).json();
    const refused = await verify(
      post({ tenderId: 7, bidder: A, challenge: issued.challenge, presentation: PRESENTATION }),
    );
    expect(refusalIn(await refused.json(), "the proof was refused")).toBe(
      "that credential has already taken this tender's bidding seat for a different organisation, so it cannot take one here as well",
    );
  });

  it("reads a body that is not JSON at all as nothing to show, rather than throwing", async () => {
    /*
     * The verify call needs the VALUE and not only the sentence — it reads `ok` and `qualification`
     * out of a success — so it cannot go through `refusalFrom`, and it was calling
     * `response.json()` unguarded. A 502 from a proxy in front of this app is HTML, so that turned
     * an outage into "Unexpected token '<'" on the one screen a supplier reads.
     */
    const proxied = () =>
      new Response("<html><body>502 Bad Gateway</body></html>", {
        status: 502,
        headers: { "content-type": "text/html" },
      });
    expect(await bodyOrNull(proxied())).toBeNull();
    expect(refusalIn(await bodyOrNull(proxied()), "the proof was refused")).toBe(
      "the proof was refused",
    );
    // An empty body is the same kind of nothing: a 204 or a dropped connection.
    expect(await bodyOrNull(new Response("", { status: 503 }))).toBeNull();
    // And a real refusal still arrives intact through the same reader.
    expect(
      refusalIn(
        await bodyOrNull(new Response(JSON.stringify({ ok: false, detail: "no" }), { status: 400 })),
        "fallback",
      ),
    ).toBe("no");
  });

  it("falls back only when there is nothing to show, and prefers a reason to a fallback", () => {
    expect(refusalIn(null, "fallback")).toBe("fallback");
    expect(refusalIn({}, "fallback")).toBe("fallback");
    expect(refusalIn({ detail: "   " }, "fallback")).toBe("fallback");
    // A machine code is worse than a sentence and better than a fallback: it is about this refusal.
    expect(refusalIn({ ok: false, reason: "wrong_purpose" }, "fallback")).toBe("wrong_purpose");
    expect(refusalIn({ reason: "x", detail: "the sentence" }, "fallback")).toBe("the sentence");
  });
});

describe("recording after an accepted proof", () => {
  const input = {
    subject: ORG_UUID,
    subjectKind: "organisation" as const,
    bidder: A,
    tenderId: 7,
  };
  const reply = (status: number, body: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it("returns the transaction hash when the agent records it, with the token and synthetic:false", async () => {
    const f = reply(200, { status: "recorded", tx: "0xabc" });
    vi.stubGlobal("fetch", f);
    expect(await recordQualification(input)).toEqual({ status: "recorded", tx: "0xabc" });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer t0ken");
    expect(JSON.parse(init.body as string).synthetic).toBe(false);
  });

  it("passes the subject kind through unchanged, which the agent refuses a body without", async () => {
    const f = reply(200, { status: "recorded", tx: "0xabc" });
    vi.stubGlobal("fetch", f);
    await recordQualification({ ...input, subject: "did:ccd:x", subjectKind: "credential" });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string).subjectKind).toBe("credential");
  });

  it("reports an unreachable agent as not-recorded, without the error text", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connect ECONNREFUSED SUBJECT-SECRET"); }));
    const r = await recordQualification({ ...input, subject: "SUBJECT-SECRET" });
    expect(r).toMatchObject({ status: "not-recorded", reason: "agent-unreachable" });
    expect(JSON.stringify(r)).not.toContain("SUBJECT-SECRET");
  });

  it("names a lagging registry as ours to fix, pointing at update-committee", async () => {
    vi.stubGlobal("fetch", reply(503, { status: "registry-behind", detail: "x" }));
    const r = await recordQualification(input);
    expect(r).toMatchObject({ status: "not-recorded", reason: "registry-behind" });
    expect((r as { detail: string }).detail).toContain("update-committee.mjs");
  });

  it("keeps a used nullifier apart from an operational failure, as the organisation's own seat", async () => {
    vi.stubGlobal("fetch", reply(409, { status: "nullifier-used", claimedBy: "0x1", nullifier: "0x2" }));
    expect(await recordQualification(input)).toEqual({
      status: "not-recorded",
      reason: "nullifier-used",
      detail: "your organisation already holds this tender's bidding seat, taken with another wallet",
    });
  });

  it("does not call the agent without a token", async () => {
    process.env.AGENT_API_TOKEN = "";
    const f = reply(200, {});
    vi.stubGlobal("fetch", f);
    expect(await recordQualification(input)).toMatchObject({ reason: "agent-not-configured" });
    expect(f).not.toHaveBeenCalled();
  });
});
