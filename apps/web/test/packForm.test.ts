/**
 * What the pack upload form refuses, and what it refuses to guess.
 *
 * `packDocumentFromForm` is the translation between a posted form and `addPackDocument`'s input,
 * and the only reason it is a separate function is that this file can exercise it without Clerk, a
 * database or a blob store. The rules it holds are refusals: this codebase has already shipped the
 * other kind. `createRequestAction` read `form.get("type") === "RFQ" ? "RFQ" : "RFI"`, so every RFP
 * silently became an RFI — a buyer was told their request was created and it was the wrong kind.
 * A pack document's `kind` is the same shape of field: three values, one of them easy to fall back
 * to, and the fallback is invisible. `process` is the dangerous one here, because a returnable
 * posted as reference is a template no bidder is asked to complete.
 *
 * The action's own refusals are at the bottom of this file rather than in a second test file, so
 * that the files created by this task stay the ones its brief names.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.hoisted(() => vi.fn());
const sessionTenant = vi.hoisted(() => vi.fn());
const addPackDocument = vi.hoisted(() => vi.fn());
const publishPack = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());
const tenderRubric = vi.hoisted(() => vi.fn());
const setTenderRubric = vi.hoisted(() => vi.fn());
const getRequest = vi.hoisted(() => vi.fn());

const FakePackError = vi.hoisted(() => class PackError extends Error {});

vi.mock("@clerk/nextjs/server", () => ({ auth: authMock }));
vi.mock("@/lib/v2/tenant", () => ({ sessionTenant }));
vi.mock("@sealedrfq/db/workspace", () => ({ getRequest }));
vi.mock("@sealedrfq/db/packs", () => ({
  addPackDocument,
  publishPack,
  PackError: FakePackError,
}));
vi.mock("next/cache", () => ({ revalidatePath }));
/**
 * The tender's own rubric, which `publishPackAction` now resolves before committing a hash.
 *
 * Defaulted to null — "this tender carries no rubric of its own" — because that is what every
 * tender published so far does, and it keeps the case below asserting what it always asserted: the
 * hash comes from this build's own weights and never from the form.
 */
vi.mock("@sealedrfq/db", () => ({
  tenderRubric,
  setTenderRubric,
  TenderRubricStoreError: class TenderRubricStoreError extends Error {},
}));

import {
  addPackDocumentAction,
  publishPackAction,
  setRubricAction,
} from "@/app/app/[org]/requests/[id]/pack/actions";
import {
  MAX_PACK_DOCUMENT_BYTES,
  PACK_DOCUMENT_KINDS,
  PackFormError,
  packDocumentFromForm,
} from "@/lib/v2/packForm";
import {
  STANDARD_RUBRIC,
  hashRubric,
  hashScoringRubric,
  rubricFromWeights,
} from "@sealedrfq/shared";

const USER = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const REQUEST = "33333333-3333-4333-8333-333333333333";

/** A posted upload, as a browser sends one: the kind from a select, the file from a file input. */
function upload(fields: {
  kind?: string;
  file?: File | string;
  [k: string]: File | string | undefined;
}): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) f.append(k, v);
  }
  return f;
}

const spec = (name = "specification.pdf", body = "a specification") => new File([body], name);

/** The error a refusal threw, or a failure if it was accepted — the sentence is under test too. */
async function refusal(p: Promise<unknown>): Promise<Error> {
  const caught = await p.then(
    () => null,
    (e: unknown) => e as Error,
  );
  if (caught === null) throw new Error("expected a refusal, and it was accepted");
  return caught;
}

describe("packDocumentFromForm", () => {
  it("reads a posted upload", async () => {
    const doc = await packDocumentFromForm(
      upload({ kind: "returnable", file: spec("pricing.xlsx", "cells") }),
    );
    expect(doc.kind).toBe("returnable");
    expect(doc.filename).toBe("pricing.xlsx");
    expect(doc.bytes.toString("utf8")).toBe("cells");
  });

  it("takes each kind the manifest can carry", async () => {
    for (const kind of PACK_DOCUMENT_KINDS) {
      await expect(packDocumentFromForm(upload({ kind, file: spec() }))).resolves.toMatchObject({
        kind,
      });
    }
    // The form must offer every kind the data layer accepts. The RFP bug was exactly this gap:
    // the type existed everywhere except the form, so a buyer could never pick it.
    expect([...PACK_DOCUMENT_KINDS].sort()).toEqual(["process", "reference", "returnable"]);
  });

  it("refuses an unknown kind instead of falling back to one", async () => {
    // The failure to avoid is not an exception, it is a success that stored the wrong kind.
    for (const kind of ["archive", "Reference", "REFERENCE", "returnables", "", "process "]) {
      await expect(packDocumentFromForm(upload({ kind, file: spec() }))).rejects.toThrow(
        PackFormError,
      );
    }
  });

  it("names the kinds it will take when it refuses one", async () => {
    const e = await refusal(packDocumentFromForm(upload({ kind: "archive", file: spec() })));
    expect(e.message).toMatch(/reference/);
    expect(e.message).toMatch(/returnable/);
    expect(e.message).toMatch(/process/);
  });

  it("refuses a missing kind rather than choosing the harmless-looking one", async () => {
    await expect(packDocumentFromForm(upload({ file: spec() }))).rejects.toThrow(PackFormError);
  });

  it("refuses a kind that arrived as a file rather than stringifying it", async () => {
    // String(File) is "[object File]", which is not a kind, but it is also not a sentence anybody
    // can act on. The refusal happens before anything is coerced.
    await expect(
      packDocumentFromForm(upload({ kind: spec() as unknown as string, file: spec() })),
    ).rejects.toThrow(PackFormError);
  });

  it("refuses a missing file", async () => {
    await expect(packDocumentFromForm(upload({ kind: "reference" }))).rejects.toThrow(
      PackFormError,
    );
  });

  it("refuses a file field that arrived as text", async () => {
    // A hand-built request can post a filename where a file belongs. There are no bytes in it.
    await expect(
      packDocumentFromForm(upload({ kind: "reference", file: "specification.pdf" })),
    ).rejects.toThrow(PackFormError);
  });

  it("refuses an empty filename", async () => {
    // An untouched file input posts exactly this: a File with no name and no bytes.
    await expect(
      packDocumentFromForm(upload({ kind: "reference", file: new File([], "") })),
    ).rejects.toThrow(PackFormError);
  });

  it("refuses a filename that is only whitespace", async () => {
    for (const name of [" ", "   ", "\t", "\n", " \t \n "]) {
      await expect(
        packDocumentFromForm(upload({ kind: "reference", file: spec(name) })),
      ).rejects.toThrow(PackFormError);
    }
  });

  it("trims a filename rather than publishing an invisible difference", async () => {
    // The filename is what a download sets in Content-Disposition and what the manifest hashes, so
    // a trailing space is a difference nobody can see in a difference that changes the root.
    const doc = await packDocumentFromForm(
      upload({ kind: "reference", file: spec("  terms.pdf \n") }),
    );
    expect(doc.filename).toBe("terms.pdf");
  });

  it("refuses an empty file", async () => {
    await expect(
      packDocumentFromForm(upload({ kind: "reference", file: new File([], "conditions.pdf") })),
    ).rejects.toThrow(PackFormError);
  });

  it("refuses a file larger than this surface can carry", async () => {
    const big = new File(["x".repeat(MAX_PACK_DOCUMENT_BYTES + 1)], "drawings.zip");
    const e = await refusal(packDocumentFromForm(upload({ kind: "reference", file: big })));
    expect(e).toBeInstanceOf(PackFormError);
    // The limit has to be in the sentence: "too large" without a number is not actionable.
    expect(e.message).toMatch(/\d/);
  });

  it("takes a file exactly at the limit", async () => {
    const edge = new File(["x".repeat(MAX_PACK_DOCUMENT_BYTES)], "drawings.zip");
    await expect(
      packDocumentFromForm(upload({ kind: "reference", file: edge })),
    ).resolves.toMatchObject({ filename: "drawings.zip" });
  });

  it("passes a path-bearing filename through for the data layer to refuse", async () => {
    // Deliberately not basenamed here. `assertPlainFilename` in packs.ts owns this rule and says
    // "a filename is a name, not a path"; stripping the directory part would be the coercion this
    // whole function exists to avoid, and it would publish a file under a name nobody chose.
    const doc = await packDocumentFromForm(
      upload({ kind: "reference", file: spec("../../etc/passwd") }),
    );
    expect(doc.filename).toBe("../../etc/passwd");
  });

  it("reads the bytes of the file it was given, not a description of it", async () => {
    const doc = await packDocumentFromForm(
      upload({ kind: "process", file: new File([new Uint8Array([0, 1, 2, 255])], "q-and-a.bin") }),
    );
    expect([...doc.bytes]).toEqual([0, 1, 2, 255]);
  });
});

/**
 * The action is an HTTP endpoint, so the page's `requireOrgAdmin` is not its gate.
 *
 * Both of these follow `profileAction`: the Clerk session is checked here and the database checks
 * again — `addPackDocument` and `publishPack` each evaluate `app.owns_request` on the connection
 * that writes. Neither of those checks is removable on the grounds that the other exists, which is
 * the distinction `test/tenant.test.ts` keeps for the rest of the application.
 */
describe("who may change a pack", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionTenant.mockResolvedValue({
      userId: USER,
      orgId: ORG,
      orgSegment: "acme",
      role: "admin",
    });
    authMock.mockResolvedValue({ has: () => true });
    addPackDocument.mockResolvedValue({ id: "doc-1", contentSha256: "a".repeat(64) });
    publishPack.mockResolvedValue({ ordinal: 1, manifestRoot: `0x${"b".repeat(64)}` });
  });

  const addForm = () => upload({ requestId: REQUEST, kind: "reference", file: spec() });
  const publishForm = () => upload({ requestId: REQUEST, deadlineAt: future(), acknowledge: "on" });
  const future = () => new Date(Date.now() + 7 * 86_400_000).toISOString();

  it("refuses a session with no active organisation", async () => {
    sessionTenant.mockResolvedValue(null);
    expect(await addPackDocumentAction(addForm())).toEqual({
      ok: false,
      error: "you are not signed in to an organization",
    });
    expect(await publishPackAction(publishForm())).toMatchObject({ ok: false });
    expect(addPackDocument).not.toHaveBeenCalled();
    expect(publishPack).not.toHaveBeenCalled();
  });

  it("refuses an ordinary member, who can post to the action without the page", async () => {
    authMock.mockResolvedValue({ has: () => false });
    expect((await addPackDocumentAction(addForm())).ok).toBe(false);
    expect((await publishPackAction(publishForm())).ok).toBe(false);
    expect(addPackDocument).not.toHaveBeenCalled();
    expect(publishPack).not.toHaveBeenCalled();
  });

  it("asks for an administrator and not merely for a member", async () => {
    const roles: string[] = [];
    authMock.mockResolvedValue({
      has: ({ role }: { role: string }) => {
        roles.push(role);
        return true;
      },
    });
    await addPackDocumentAction(addForm());
    expect(roles).toEqual(["org:admin"]);
  });

  it("hands the data layer the session's organisation rather than the caller's", async () => {
    // The request id comes from the form because only the caller knows which tender this is, and
    // `app.owns_request` on the writing connection is what refuses one that is not theirs.
    await addPackDocumentAction(upload({ requestId: REQUEST, kind: "reference", file: spec() }));
    expect(addPackDocument).toHaveBeenCalledWith(
      USER,
      ORG,
      expect.objectContaining({ requestId: REQUEST }),
    );
  });
});

describe("adding a document", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionTenant.mockResolvedValue({
      userId: USER,
      orgId: ORG,
      orgSegment: "acme",
      role: "admin",
    });
    authMock.mockResolvedValue({ has: () => true });
    addPackDocument.mockResolvedValue({ id: "doc-1", contentSha256: "a".repeat(64) });
  });

  it("passes the kind, the filename and the bytes through", async () => {
    await addPackDocumentAction(
      upload({ requestId: REQUEST, kind: "returnable", file: spec("pricing.xlsx", "cells") }),
    );
    expect(addPackDocument).toHaveBeenCalledWith(USER, ORG, {
      requestId: REQUEST,
      kind: "returnable",
      filename: "pricing.xlsx",
      bytes: expect.any(Buffer),
      supersedes: undefined,
    });
  });

  it("passes a replacement's predecessor through without validating it here", async () => {
    // `addPackDocument` checks it is a uuid and the foreign key checks it belongs to this tender.
    await addPackDocumentAction(
      upload({ requestId: REQUEST, kind: "reference", file: spec(), supersedes: "doc-0" }),
    );
    expect(addPackDocument).toHaveBeenCalledWith(
      USER,
      ORG,
      expect.objectContaining({ supersedes: "doc-0" }),
    );
  });

  it("reads an empty replaces field as a new document, not as a replacement of nothing", async () => {
    // The select's first option posts "". A string there would be refused as a malformed id.
    await addPackDocumentAction(
      upload({ requestId: REQUEST, kind: "reference", file: spec(), supersedes: "" }),
    );
    expect(addPackDocument).toHaveBeenCalledWith(
      USER,
      ORG,
      expect.objectContaining({ supersedes: undefined }),
    );
  });

  it("reports the data layer's own refusal in its own words", async () => {
    // The sentence a buyer needs here is "this pack is published, so a change to it is an
    // addendum" — the sole-instrument rule. Replacing it with "something went wrong" would hide
    // the one thing that explains why the pack did not change.
    addPackDocument.mockRejectedValue(
      new FakePackError("this pack is published, so a change to it is an addendum"),
    );
    expect(await addPackDocumentAction(addForm())).toEqual({
      ok: false,
      error: "this pack is published, so a change to it is an addendum",
    });
  });

  it("does not describe an unexpected failure to the caller", async () => {
    addPackDocument.mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.4:5432"));
    const r = await addPackDocumentAction(addForm());
    expect(r).toEqual({ ok: false, error: "we could not add that document to the pack" });
  });

  it("reports a refused upload as the form's sentence rather than as a crash", async () => {
    expect(await addPackDocumentAction(upload({ requestId: REQUEST, file: spec() }))).toMatchObject(
      {
        ok: false,
      },
    );
    expect(addPackDocument).not.toHaveBeenCalled();
  });

  const addForm = () => upload({ requestId: REQUEST, kind: "reference", file: spec() });
});

/**
 * Publication is the irreversible step, and the deadline and the rubric become part of it.
 *
 * `publishPack` fixes the effective set, the deadline and the rubric hash as one root; 0022 then
 * refuses to let the tender be deleted; and `addPackDocument` refuses outright afterwards. So the
 * three things worth pinning here are that the instant is an instant, that the rubric is this
 * build's and not the caller's, and that the acknowledgement the page shows is actually required.
 */
describe("publishing a pack", () => {
  const future = () => new Date(Date.now() + 7 * 86_400_000).toISOString();
  const publishForm = (over: Record<string, string> = {}) =>
    upload({ requestId: REQUEST, deadlineAt: future(), acknowledge: "on", ...over });

  beforeEach(() => {
    vi.clearAllMocks();
    // AFTER `clearAllMocks`, which would otherwise wipe it. Null is "this tender carries no rubric
    // of its own", which every tender published so far does — so the cases below keep asserting
    // what they always asserted, and only the two new ones set anything else.
    tenderRubric.mockResolvedValue(null);
    // The action now reads the request to learn whether it advertises publicly.
    getRequest.mockResolvedValue({ id: REQUEST, org_id: ORG, invite_only: false });
    sessionTenant.mockResolvedValue({
      userId: USER,
      orgId: ORG,
      orgSegment: "acme",
      role: "admin",
    });
    authMock.mockResolvedValue({ has: () => true });
    publishPack.mockResolvedValue({ ordinal: 1, manifestRoot: `0x${"b".repeat(64)}` });
  });

  it("publishes with the deadline it was given, as an instant", async () => {
    const at = future();
    expect(await publishPackAction(publishForm({ deadlineAt: at }))).toEqual({ ok: true });
    const [, , input] = publishPack.mock.calls[0];
    expect(input.requestId).toBe(REQUEST);
    expect(input.deadlineAt.toISOString()).toBe(at);
  });

  it("commits to the rubric this build scores with, not to one the caller sent", async () => {
    // A rubric hash from the form would let a crafted call publish a pack committing to criteria
    // the evaluator cannot reproduce, which is the defect `scoringRubric.ts` was written to end.
    tenderRubric.mockResolvedValue(null);
    await publishPackAction(publishForm({ rubricHash: `0x${"f".repeat(64)}` }));
    const [, , input] = publishPack.mock.calls[0];
    expect(input.rubricHash).toBe(hashScoringRubric(STANDARD_RUBRIC));
  });

  /**
   * AND WHEN THE TENDER HAS ONE, THE PACK COMMITS THAT. This is the half the column exists for: the
   * pack's manifest root is what bidders price against, so a per-tender rubric that was not hashed
   * into it would be a rubric nobody was ever shown. The create parameters then carry this same
   * value to the chain rather than recomputing it — which is the divergence `tenderRubricHash`
   * exists to prevent.
   */
  it("commits the tender's own rubric when it has one", async () => {
    const own = rubricFromWeights({ price: 7000, delivery: 2000, quality: 1000 });
    tenderRubric.mockResolvedValue(own);
    await publishPackAction(publishForm());
    const [, , input] = publishPack.mock.calls[0];
    expect(input.rubricHash).toBe(hashRubric(own));
    expect(input.rubricHash).not.toBe(hashScoringRubric(STANDARD_RUBRIC));
  });

  /**
   * AN INVITE-ONLY TENDER CANNOT COMMIT CRITERIA OF ITS OWN, and this is the case that found it.
   *
   * `publicPackUri` gives an invite-only request no address, so `metadataURI` goes on chain empty.
   * The evaluator then has nowhere to fetch criteria from, falls back to the standard weights,
   * hashes those, and compares against a `rubricHash` taken over the buyer's own — which cannot
   * match. No winner is recommended, `award` reverts on the missing attestation, and the tender's
   * only exit is `closeNoAward`. Every step is correct; the combination is the fault, and a buyer
   * reaches it by doing something entirely reasonable.
   */
  it("refuses to publish a custom rubric on an invite-only tender", async () => {
    getRequest.mockResolvedValue({ id: REQUEST, org_id: ORG, invite_only: true });
    tenderRubric.mockResolvedValue(rubricFromWeights({ price: 7000, delivery: 2000, quality: 1000 }));
    const out = await publishPackAction(publishForm());
    expect(out.ok).toBe(false);
    expect(publishPack).not.toHaveBeenCalled();
    // The sentence names both ways out, because the buyer has to choose one.
    expect((out as { error: string }).error).toMatch(/advertise this tender publicly/i);
  });

  it("still publishes the standard weights on an invite-only tender", async () => {
    // The default needs no publication: it is what every tender falls back to, so an invite-only
    // tender with no rubric of its own is unaffected — which is every invite-only tender today.
    getRequest.mockResolvedValue({ id: REQUEST, org_id: ORG, invite_only: true });
    tenderRubric.mockResolvedValue(null);
    const out = await publishPackAction(publishForm());
    expect(out).toEqual({ ok: true });
    const [, , input] = publishPack.mock.calls[0];
    expect(input.rubricHash).toBe(hashScoringRubric(STANDARD_RUBRIC));
  });

  /**
   * A STORED RUBRIC THAT CANNOT BE PUBLISHED STOPS THE PUBLICATION, rather than quietly becoming
   * the standard weights. Silently committing different criteria from the ones the buyer set is the
   * one outcome worse than refusing — the tender would be awarded against something nobody chose,
   * and the hash would match it perfectly.
   */
  it("refuses to publish when the stored rubric names something unscoreable", async () => {
    tenderRubric.mockResolvedValue({
      schema: "sealedrfq.rubric.v2",
      version: 1,
      criteria: [
        { id: "vibes", label: "Vibes", weightBps: 10_000, direction: "higher_is_better" },
      ],
    });
    const out = await publishPackAction(publishForm());
    expect(out.ok).toBe(false);
    expect(publishPack).not.toHaveBeenCalled();
  });

  it("refuses a deadline that is not an instant", async () => {
    // A datetime-local value carries no zone, so the server's own time zone would decide what it
    // meant. The browser converts; anything else is refused rather than read in server time.
    for (const bad of ["", "2026-12-01T17:00", "2026-12-01", "tomorrow", "2026-13-45T00:00:00Z"]) {
      expect(await publishPackAction(publishForm({ deadlineAt: bad }))).toMatchObject({
        ok: false,
      });
    }
    expect(publishPack).not.toHaveBeenCalled();
  });

  it("refuses a deadline that has already passed", async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    expect((await publishPackAction(publishForm({ deadlineAt: past }))).ok).toBe(false);
    expect(publishPack).not.toHaveBeenCalled();
  });

  it("refuses to publish without the acknowledgement the page asks for", async () => {
    const f = upload({ requestId: REQUEST, deadlineAt: future() });
    expect((await publishPackAction(f)).ok).toBe(false);
    expect(publishPack).not.toHaveBeenCalled();
  });

  it("reads anything but a ticked box as unticked", async () => {
    for (const v of ["off", "false", "yes", "true", " on"]) {
      expect((await publishPackAction(publishForm({ acknowledge: v }))).ok).toBe(false);
    }
    expect(publishPack).not.toHaveBeenCalled();
  });

  it("reports the data layer's refusal of an empty pack in its own words", async () => {
    publishPack.mockRejectedValue(
      new FakePackError("a pack with no documents cannot be published"),
    );
    expect(await publishPackAction(publishForm())).toEqual({
      ok: false,
      error: "a pack with no documents cannot be published",
    });
  });

  it("does not describe an unexpected failure to the caller", async () => {
    publishPack.mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.4:5432"));
    expect(await publishPackAction(publishForm())).toEqual({
      ok: false,
      error: "we could not publish that pack",
    });
  });

  it("revalidates the pack page and the request it hangs off", async () => {
    await publishPackAction(publishForm());
    const paths = revalidatePath.mock.calls.map((c) => c[0]);
    expect(paths).toContain(`/app/acme/requests/${REQUEST}/pack`);
    expect(paths).toContain(`/app/acme/requests/${REQUEST}`);
  });
});

describe("setting the weights bids are scored against", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionTenant.mockResolvedValue({
      userId: USER,
      orgId: ORG,
      orgSegment: "acme",
      role: "admin",
    });
    authMock.mockResolvedValue({ has: () => true });
    getRequest.mockResolvedValue({ id: REQUEST, org_id: ORG });
    setTenderRubric.mockResolvedValue(undefined);
  });

  /**
   * WHOLE PERCENTAGES IN, BASIS POINTS OUT. `rubric.v2` scores in integers end to end because the
   * document is hashed — 33.33% would have to be rounded somewhere, and two callers rounding
   * differently produce two hashes for one intention.
   */
  it("stores the weights as a v2 rubric in basis points", async () => {
    const out = await setRubricAction(REQUEST, { price: 70, delivery: 20, quality: 10 });
    expect(out).toEqual({ ok: true });
    const [, , , stored] = setTenderRubric.mock.calls[0];
    expect(stored.schema).toBe("sealedrfq.rubric.v2");
    expect(stored.criteria.find((c: { id: string }) => c.id === "price").weightBps).toBe(7000);
  });

  it("refuses weights that do not total 100, rather than scaling them", async () => {
    // Normalising would publish criteria the buyer did not choose, with a hash that matches them
    // perfectly — which is the one outcome worse than refusing.
    const out = await setRubricAction(REQUEST, { price: 70, delivery: 20, quality: 20 });
    expect(out.ok).toBe(false);
    expect(setTenderRubric).not.toHaveBeenCalled();
  });

  it("refuses a weight that is not a whole percentage", async () => {
    expect((await setRubricAction(REQUEST, { price: 50.5, delivery: 30, quality: 20 })).ok).toBe(
      false,
    );
    expect((await setRubricAction(REQUEST, { price: -10, delivery: 60, quality: 50 })).ok).toBe(
      false,
    );
    expect(setTenderRubric).not.toHaveBeenCalled();
  });

  it("keeps a zero weight rather than dropping the criterion", async () => {
    // The published rubric then says "this tender considered delivery and gave it no weight",
    // which a bidder can read, instead of leaving them to guess whether it was considered at all.
    await setRubricAction(REQUEST, { price: 100, delivery: 0, quality: 0 });
    const [, , , stored] = setTenderRubric.mock.calls[0];
    expect(stored.criteria).toHaveLength(3);
    expect(stored.criteria.find((c: { id: string }) => c.id === "delivery").weightBps).toBe(0);
  });

  it("clears back to the standard weights with null", async () => {
    await setRubricAction(REQUEST, null);
    expect(setTenderRubric).toHaveBeenCalledWith(USER, ORG, REQUEST, null);
  });

  it("is refused for a member who is not an administrator", async () => {
    authMock.mockResolvedValue({ has: () => false });
    expect((await setRubricAction(REQUEST, { price: 50, delivery: 30, quality: 20 })).ok).toBe(
      false,
    );
    expect(setTenderRubric).not.toHaveBeenCalled();
  });

  it("is refused on a tender this organisation does not own", async () => {
    getRequest.mockResolvedValue({ id: REQUEST, org_id: "someone-else" });
    expect((await setRubricAction(REQUEST, { price: 50, delivery: 30, quality: 20 })).ok).toBe(
      false,
    );
    expect(setTenderRubric).not.toHaveBeenCalled();
  });
});
