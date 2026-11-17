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
const listMemberWallets = vi.hoisted(() => vi.fn());
const verifyQualificationPresentation = vi.hoisted(() => vi.fn());
const getPublicData = vi.hoisted(() => vi.fn());
/** A constructor, so `new` in the route produces something with the one method it calls. */
const nodeClient = vi.hoisted(() =>
  vi.fn(function () {
    return { getCryptographicParameters: async () => ({}) };
  }),
);

vi.mock("@clerk/nextjs/server", () => ({ auth: authMock }));
vi.mock("@sealedrfq/db", () => ({
  PostgresChallengeStore: class {
    constructor() {
      return store;
    }
  },
  bindCredentialToOrg,
}));
vi.mock("@sealedrfq/db/identity", () => ({ upsertUser, upsertOrganization }));
vi.mock("@sealedrfq/db/signers", () => ({ listMemberWallets }));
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

import { precheckChallenge } from "@sealedrfq/concordium/presentation";
import { recordQualification } from "../lib/agent";
import { purposeFor } from "../lib/v2/qualification";
import { refusalFrom, refusalIn } from "../lib/v2/refusal";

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

const link = (address: string, account_type: "eoa" | "contract") => ({
  id: "33333333-3333-4333-8333-333333333333",
  user_id: USER_UUID,
  clerk_user_id: CLERK_USER,
  chain_namespace: "eip155",
  chain_id: 1,
  address,
  account_type,
  verified_at: "2026-01-01T00:00:00Z",
  revoked_at: null,
});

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
  listMemberWallets.mockResolvedValue([]);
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

  it("says nothing was recorded when the seat cannot be written, and does not ask the agent", async () => {
    bindCredentialToOrg.mockRejectedValue(new Error("42501"));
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
    expect(() => asked()).toThrow();
  });
});

describe("what the pre-proof call says about the bidder address", () => {
  const issue = async (bidder = A) => {
    const { challenge } = await routes();
    return (await challenge(post({ tenderId: 7, bidder }))).json();
  };

  it("names a linked Safe as a contract, before any proof is made", async () => {
    // Lowercased in the row, checksummed in the request: one address.
    listMemberWallets.mockResolvedValue([link(A.toLowerCase(), "contract")]);
    const issued = await issue();
    expect(issued.bidderAccountType).toBe("contract");
    expect(issued.challenge).toMatch(/^[0-9a-f]{64}$/);
  });

  it("names an ordinary key as an eoa", async () => {
    listMemberWallets.mockResolvedValue([link(A, "eoa")]);
    expect((await issue()).bidderAccountType).toBe("eoa");
  });

  it("says unlinked for an address this organisation has no live link for", async () => {
    listMemberWallets.mockResolvedValue([link(B, "contract")]);
    expect((await issue()).bidderAccountType).toBe("unlinked");
  });

  it("says unknown when the lookup fails, rather than claiming the address is ordinary", async () => {
    listMemberWallets.mockRejectedValue(new Error("no connection"));
    const issued = await issue();
    expect(issued.bidderAccountType).toBe("unknown");
    // A missing warning must not cost the supplier their challenge.
    expect(issued.challenge).toMatch(/^[0-9a-f]{64}$/);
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
