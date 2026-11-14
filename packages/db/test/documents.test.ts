import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

process.env.DOCUMENT_DIR = mkdtempSync(join(tmpdir(), "docs-"));
process.env.DOCUMENT_ENCRYPTION_KEY = randomBytes(32).toString("hex");

const { DocumentError, documentsForRequest, getDocument, putDocument } = await import(
  "../src/documents.js"
);
const { pool } = await import("../src/index.js");

const reachable = await pool
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) console.warn("\n  skipping document tests: no database at localhost:5433\n");
const withDb = reachable ? describe : describe.skip;

const BUYER = "11111111-1111-1111-1111-111111111111";
const SUP_A = "22222222-2222-2222-2222-222222222222";
const SUP_B = "33333333-3333-3333-3333-333333333333";
/** A third organization: not the buyer, not invited, not a party to anything here. */
const OUTSIDER = "44444444-4444-4444-4444-444444444444";
const ORG_BUYER = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_A = "aaaaaaaa-0000-0000-0000-000000000002";
const ORG_B = "aaaaaaaa-0000-0000-0000-000000000003";
const ORG_OUT = "aaaaaaaa-0000-0000-0000-000000000004";
const RFI = "bbbbbbbb-0000-0000-0000-000000000001";
/** A second request of the buyer's, so "attached to this request" can be shown to mean it. */
const OTHER_RFI = "bbbbbbbb-0000-0000-0000-000000000002";

const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq",
});

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE request_responses, request_invitations, documents, requests, memberships,
             organizations, users RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES ('${BUYER}','user_buyer'), ('${SUP_A}','user_a'), ('${SUP_B}','user_b'), ('${OUTSIDER}','user_out');
    INSERT INTO organizations (id, name, clerk_org_id) VALUES
      ('${ORG_BUYER}','Northwind','org_buyer'), ('${ORG_A}','Supplier A','org_a'), ('${ORG_B}','Supplier B','org_b'), ('${ORG_OUT}','Outsider','org_out');
    INSERT INTO memberships (org_id, user_id) VALUES
      ('${ORG_BUYER}','${BUYER}'), ('${ORG_A}','${SUP_A}'), ('${ORG_B}','${SUP_B}'), ('${ORG_OUT}','${OUTSIDER}');
    INSERT INTO requests (id, org_id, type, status, title, description) VALUES
      ('${RFI}','${ORG_BUYER}','RFI','open','Route optimisation','What a 40-vehicle fleet needs to route itself.'),
      ('${OTHER_RFI}','${ORG_BUYER}','RFI','open','Warehouse racking','Racking for a 6,000 pallet bay.');
    INSERT INTO request_invitations (request_id, org_id) VALUES ('${RFI}','${ORG_A}'), ('${RFI}','${ORG_B}');
  `);
});

afterAll(async () => {
  await admin.end();
  await pool.end();
});

const SECRET = Buffer.from("our confidential pricing model");

const upload = () =>
  putDocument(SUP_A, { orgId: ORG_A, requestId: RFI, filename: "a-pricing.pdf", bytes: SECRET });

withDb("reading a private document", () => {
  it("returns the exact bytes to the organization that uploaded it", async () => {
    const doc = await upload();
    const got = await getDocument(SUP_A, ORG_A, doc.id);
    expect(got.bytes.equals(SECRET)).toBe(true);
    expect(got.filename).toBe("a-pricing.pdf");
  });

  it("reaches the buyer who asked for it", async () => {
    const doc = await upload();
    await expect(getDocument(BUYER, ORG_BUYER, doc.id)).resolves.toMatchObject({
      filename: "a-pricing.pdf",
    });
  });

  it("is refused to a rival supplier holding the document id", async () => {
    // Supplier B is invited to the same request, so it is not a stranger. It still must not read
    // another bidder's attachment.
    const doc = await upload();
    await expect(getDocument(SUP_B, ORG_B, doc.id)).rejects.toThrow(/not yours to read/);
  });

  it("is refused to a caller with no session at all", async () => {
    const doc = await upload();
    await expect(
      getDocument("00000000-0000-0000-0000-000000000000", ORG_A, doc.id),
    ).rejects.toThrow(DocumentError);
  });
});

/**
 * The listing accessor the copilot needs, held to exactly the policy `getDocument` is held to.
 *
 * A listing is the dangerous shape: `getDocument` makes a caller name an id they are not supposed
 * to be able to guess, and an enumerator hands out the ids. So the question these tests ask is not
 * "does it return rows" but "does it return the same rows the single-document read would allow",
 * and the one that matters most is the third organization seeing nothing at all.
 */
withDb("listing the documents attached to a request", () => {
  const uploadB = () =>
    putDocument(SUP_B, { orgId: ORG_B, requestId: RFI, filename: "b-pricing.pdf", bytes: SECRET });

  it("gives the buyer who asked for them every bidder's attachment", async () => {
    await upload();
    await uploadB();
    const listed = await documentsForRequest(BUYER, ORG_BUYER, RFI);
    expect(listed.map((d) => d.filename).sort()).toEqual(["a-pricing.pdf", "b-pricing.pdf"]);
  });

  it("carries the sha256, so a reader can check the bytes they are later handed", async () => {
    const doc = await upload();
    const [listed] = await documentsForRequest(BUYER, ORG_BUYER, RFI);
    expect(listed?.sha256).toBe(doc.sha256);
    expect(listed?.id).toBe(doc.id);
  });

  it("gives an invited supplier its own attachment and not its rival's", async () => {
    // Supplier B is invited to the same request, so it is not a stranger, and a listing is exactly
    // the thing that would quietly turn that invitation into a view of everyone else's files.
    await upload();
    await uploadB();
    const listed = await documentsForRequest(SUP_B, ORG_B, RFI);
    expect(listed.map((d) => d.filename)).toEqual(["b-pricing.pdf"]);
  });

  it("shows a third organization nothing at all", async () => {
    // The negative test. ORG_OUT neither owns the request nor was invited to it, and it holds no
    // documents of its own, so the honest answer is the same empty list it would get for a request
    // that does not exist.
    await upload();
    await uploadB();
    expect(await documentsForRequest(OUTSIDER, ORG_OUT, RFI)).toEqual([]);
  });

  it("shows nothing to a caller with no session", async () => {
    await upload();
    expect(await documentsForRequest("00000000-0000-0000-0000-000000000000", ORG_A, RFI)).toEqual(
      [],
    );
  });

  it("does not leak an id that the same caller could not then read", async () => {
    // The property that makes the accessor safe to feed into getDocument: every id it hands out is
    // one this caller is entitled to the bytes of. Proven by reading them all.
    await upload();
    await uploadB();
    for (const d of await documentsForRequest(BUYER, ORG_BUYER, RFI)) {
      await expect(getDocument(BUYER, ORG_BUYER, d.id)).resolves.toMatchObject({
        sha256: d.sha256,
      });
    }
    for (const d of await documentsForRequest(SUP_B, ORG_B, RFI)) {
      await expect(getDocument(SUP_B, ORG_B, d.id)).resolves.toBeTruthy();
    }
  });

  it("lists the documents of this request only", async () => {
    await upload();
    await putDocument(BUYER, {
      orgId: ORG_BUYER,
      requestId: OTHER_RFI,
      filename: "racking-spec.pdf",
      bytes: SECRET,
    });
    // An org-level document attached to no request: the buyer owns it and still must not find it
    // here, because "attached to this request" is what the copilot is asking about.
    await putDocument(BUYER, { orgId: ORG_BUYER, filename: "unfiled.pdf", bytes: SECRET });
    const listed = await documentsForRequest(BUYER, ORG_BUYER, RFI);
    expect(listed.map((d) => d.filename)).toEqual(["a-pricing.pdf"]);
  });

  it("treats a request id that cannot exist as a question with an empty answer", async () => {
    await upload();
    expect(await documentsForRequest(BUYER, ORG_BUYER, "not-a-uuid")).toEqual([]);
  });
});

withDb("what is actually on disk", () => {
  it("is not the plaintext", async () => {
    await upload();
    const files = walk(process.env.DOCUMENT_DIR as string);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const raw = readFileSync(f);
      expect(raw.includes(SECRET)).toBe(false);
      // iv(12) + tag(16) + at least a byte of ciphertext.
      expect(raw.length).toBeGreaterThan(28);
    }
  });

  it("is not named after the content, so holding the file does not locate it", async () => {
    const doc = await upload();
    const sha = doc.sha256;
    const files = walk(process.env.DOCUMENT_DIR as string);
    expect(files.some((f) => f.includes(sha))).toBe(false);
  });

  it("is readable only by its owner on the file system", async () => {
    await upload();
    for (const f of walk(process.env.DOCUMENT_DIR as string)) {
      expect(statSync(f).mode & 0o077).toBe(0);
    }
  });

  it("refuses to hand back a file that was altered", async () => {
    const doc = await upload();
    // Located by its storage key rather than by taking the newest file on disk: documents from
    // earlier tests are still there, and tampering with the wrong one would make this pass without
    // testing anything.
    const { rows } = await admin.query<{ storage_key: string }>(
      "SELECT storage_key FROM documents WHERE id = $1",
      [doc.id],
    );
    const k = rows[0]?.storage_key as string;
    const file = walk(process.env.DOCUMENT_DIR as string).find((f) => f.endsWith(k)) as string;
    expect(file).toBeTruthy();

    const raw = readFileSync(file);
    raw[raw.length - 1] ^= 0xff; // flip a bit in the ciphertext
    writeFileSync(file, raw);
    await expect(getDocument(SUP_A, ORG_A, doc.id)).rejects.toThrow(/integrity check/);
  });
});

withDb("the encryption key", () => {
  it("is required, and a short one is refused rather than padded", async () => {
    const saved = process.env.DOCUMENT_ENCRYPTION_KEY;
    process.env.DOCUMENT_ENCRYPTION_KEY = "";
    await expect(upload()).rejects.toThrow(/DOCUMENT_ENCRYPTION_KEY is not set/);
    process.env.DOCUMENT_ENCRYPTION_KEY = "abcd";
    await expect(upload()).rejects.toThrow(/32 bytes of hex/);
    process.env.DOCUMENT_ENCRYPTION_KEY = saved;
  });

  it("leaves no orphaned bytes when the row cannot be written", async () => {
    const before = walk(process.env.DOCUMENT_DIR as string).length;
    // ORG_B is not an organization this user belongs to, so RLS refuses the insert.
    await expect(
      putDocument(SUP_A, { orgId: ORG_B, filename: "forged.pdf", bytes: SECRET }),
    ).rejects.toThrow();
    expect(walk(process.env.DOCUMENT_DIR as string).length).toBe(before);
  });
});

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}
