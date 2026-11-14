import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool, withTenant } from "../src/index.js";
import {
  WorkflowError,
  convertToTender,
  createRequest,
  invite,
  respond,
  setStatus,
} from "../src/requests.js";
import { getRequest } from "../src/workspace.js";

const reachable = await pool
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) console.warn("\n  skipping request tests: no database at localhost:5433\n");
const withDb = reachable ? describe : describe.skip;

const BUYER = "11111111-1111-1111-1111-111111111111";
const SUP_A = "22222222-2222-2222-2222-222222222222";
const SUP_B = "33333333-3333-3333-3333-333333333333";
const ORG_BUYER = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_A = "aaaaaaaa-0000-0000-0000-000000000002";
const ORG_B = "aaaaaaaa-0000-0000-0000-000000000003";

const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq",
});

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE request_responses, request_invitations, documents, requests, memberships,
             organizations, users RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${BUYER}','user_buyer'), ('${SUP_A}','user_a'), ('${SUP_B}','user_b');
    INSERT INTO organizations (id, name, clerk_org_id) VALUES
      ('${ORG_BUYER}','Northwind','org_buyer'), ('${ORG_A}','Supplier A','org_a'), ('${ORG_B}','Supplier B','org_b');
    INSERT INTO memberships (org_id, user_id) VALUES
      ('${ORG_BUYER}','${BUYER}'), ('${ORG_A}','${SUP_A}'), ('${ORG_B}','${SUP_B}');
  `);
});

afterAll(async () => {
  await admin.end();
  await pool.end();
});

const openRfi = async (title = "Route optimisation") => {
  const rfi = await createRequest(BUYER, {
    orgId: ORG_BUYER,
    type: "RFI",
    title,
    description: "What a 40-vehicle fleet would need to route itself.",
    inviteOnly: true,
  });
  await setStatus(BUYER, ORG_BUYER, rfi.id, "open");
  return rfi;
};

withDb("an RFI", () => {
  it("starts as a draft only its own organization can see", async () => {
    const rfi = await createRequest(BUYER, {
      orgId: ORG_BUYER,
      type: "RFI",
      title: "Draft",
      description: "Not yet shown to anyone.",
      inviteOnly: true,
    });
    expect(rfi.status).toBe("draft");
    const supplierSees = await withTenant(
      SUP_A,
      ORG_A,
      async (q) => (await q.query("SELECT id FROM requests WHERE id = $1", [rfi.id])).rowCount,
    );
    expect(supplierSees).toBe(0);
  });

  it("takes responses only while open", async () => {
    const rfi = await openRfi();
    await invite(BUYER, ORG_BUYER, rfi.id, ORG_A);
    await expect(
      respond(SUP_A, { requestId: rfi.id, orgId: ORG_A, body: "our approach" }),
    ).resolves.toBeTruthy();

    await setStatus(BUYER, ORG_BUYER, rfi.id, "closed");
    await expect(respond(SUP_A, { requestId: rfi.id, orgId: ORG_A, body: "late" })).rejects.toThrow(
      /closed request takes no responses/,
    );
  });

  it("cannot be answered by a supplier who was not invited", async () => {
    const rfi = await openRfi();
    await invite(BUYER, ORG_BUYER, rfi.id, ORG_A);
    await expect(
      respond(SUP_B, { requestId: rfi.id, orgId: ORG_B, body: "uninvited" }),
    ).rejects.toThrow(/not invited/);
  });

  it("cannot be invited to by anyone but the buyer", async () => {
    const rfi = await openRfi();
    await expect(invite(SUP_A, ORG_A, rfi.id, ORG_A)).rejects.toThrow(/not yours to change/);
  });
});

withDb("converting an RFI into a tender", () => {
  it("creates a new request and leaves the RFI intact", async () => {
    const rfi = await openRfi();
    await invite(BUYER, ORG_BUYER, rfi.id, ORG_A);
    await respond(SUP_A, { requestId: rfi.id, orgId: ORG_A, body: "our approach" });

    const { tender, rfi: after } = await convertToTender(BUYER, ORG_BUYER, {
      rfiId: rfi.id,
      type: "RFQ",
      title: "Route optimisation, tendered",
      description: "Licences and integration for 40 vehicles, priced per vehicle per month.",
    });

    // A new document, not the old one rewritten: suppliers answered the RFI knowing it bound them
    // to nothing, and editing it in place would change what they agreed to after the fact.
    expect(tender.id).not.toBe(rfi.id);
    expect(tender.type).toBe("RFQ");
    expect(tender.parent_rfi_id).toBe(rfi.id);
    expect(after.status).toBe("converted");
    expect(after.type).toBe("RFI");

    // The RFI keeps its own answers.
    const responses = await withTenant(
      BUYER,
      ORG_BUYER,
      async (q) =>
        (await q.query("SELECT id FROM request_responses WHERE request_id = $1", [rfi.id]))
          .rowCount,
    );
    expect(responses).toBe(1);
  });

  it("produces a draft, so opening it stays a separate human act", async () => {
    const rfi = await openRfi();
    const { tender } = await convertToTender(BUYER, ORG_BUYER, {
      rfiId: rfi.id,
      type: "RFQ",
      title: "T",
      description: "Priced on what the RFI's answers showed was possible.",
    });
    expect(tender.status).toBe("draft");
  });

  it("refuses to convert twice", async () => {
    const rfi = await openRfi();
    await convertToTender(BUYER, ORG_BUYER, {
      rfiId: rfi.id,
      type: "RFQ",
      title: "first",
      description: "The first attempt.",
    });
    await expect(
      convertToTender(BUYER, ORG_BUYER, {
        rfiId: rfi.id,
        type: "RFQ",
        title: "second",
        description: "The second attempt.",
      }),
    ).rejects.toThrow(/converted request is final/);
  });

  it("refuses to convert an RFQ", async () => {
    const rfq = await createRequest(BUYER, {
      orgId: ORG_BUYER,
      type: "RFQ",
      title: "Already",
      description: "Already a tender.",
      inviteOnly: true,
    });
    await expect(
      convertToTender(BUYER, ORG_BUYER, {
        rfiId: rfq.id,
        type: "RFQ",
        title: "nope",
        description: "Not convertible.",
      }),
    ).rejects.toThrow(/only an RFI can be converted/);
  });

  it("cannot be done by a supplier who merely answered it", async () => {
    const rfi = await openRfi();
    await invite(BUYER, ORG_BUYER, rfi.id, ORG_A);
    await respond(SUP_A, { requestId: rfi.id, orgId: ORG_A, body: "our approach" });
    await expect(
      convertToTender(SUP_A, ORG_A, {
        rfiId: rfi.id,
        type: "RFQ",
        title: "hijack",
        description: "Someone else's tender.",
      }),
    ).rejects.toThrow(/not yours to change/);
  });

  it("stops the RFI taking further answers", async () => {
    const rfi = await openRfi();
    await invite(BUYER, ORG_BUYER, rfi.id, ORG_A);
    await convertToTender(BUYER, ORG_BUYER, {
      rfiId: rfi.id,
      type: "RFQ",
      title: "T",
      description: "Priced on what the RFI's answers showed was possible.",
    });
    await expect(
      respond(SUP_A, { requestId: rfi.id, orgId: ORG_A, body: "too late" }),
    ).rejects.toThrow(/converted request takes no responses/);
  });
});

withDb("the status machine", () => {
  it("refuses a move that is not on the map", async () => {
    const rfi = await createRequest(BUYER, {
      orgId: ORG_BUYER,
      type: "RFI",
      title: "D",
      description: "A draft that will try an illegal move.",
      inviteOnly: true,
    });
    await expect(setStatus(BUYER, ORG_BUYER, rfi.id, "closed")).rejects.toThrow(WorkflowError);
    await expect(setStatus(BUYER, ORG_BUYER, rfi.id, "closed")).rejects.toThrow(
      /can only become open/,
    );
  });

  it("treats cancelled as final", async () => {
    const rfi = await openRfi();
    await setStatus(BUYER, ORG_BUYER, rfi.id, "cancelled");
    await expect(setStatus(BUYER, ORG_BUYER, rfi.id, "open")).rejects.toThrow(/final/);
  });
});

/*
 * The two fields the form stopped asking for.
 *
 * Both were on the V1 form — `description` as "Scope / Problem statement", `inviteOnly` as
 * "visibility: public | invited" — and both went in bd1f801 with everything else. Without a
 * description there is nothing for a public notice to say, and `inviteOnly` defaulted to true with
 * no caller ever passing it, which is why every request in this database is invite-only and the
 * public tender page shows nothing.
 */
withDb("the notice a request carries", () => {
  it("stores the description a buyer typed", async () => {
    const r = await createRequest(BUYER, {
      orgId: ORG_BUYER,
      type: "RFQ",
      title: "Scanners",
      description: "200 USB-C barcode scanners, delivered to Rotterdam.",
      inviteOnly: false,
    });
    expect((await getRequest(BUYER, ORG_BUYER, r.id))?.description).toBe(
      "200 USB-C barcode scanners, delivered to Rotterdam.",
    );
  });

  it("refuses a request with no description", async () => {
    await expect(
      createRequest(BUYER, {
        orgId: ORG_BUYER,
        type: "RFQ",
        title: "Scanners",
        description: "   ",
        inviteOnly: false,
      }),
    ).rejects.toThrow();
  });

  it("records an open tender as open", async () => {
    const r = await createRequest(BUYER, {
      orgId: ORG_BUYER,
      type: "RFQ",
      title: "Open",
      description: "Anyone may bid.",
      inviteOnly: false,
    });
    expect((await getRequest(BUYER, ORG_BUYER, r.id))?.invite_only).toBe(false);
  });

  /**
   * The title's bound, which did not exist at any layer until 0033.
   *
   * `description` got a bound in 0028 and a sentence in `requireDescription`; `title` went onto the
   * same world-readable page in the same plan with neither, and it is the page's `<h1>`, its
   * `<title>` tag and its metadata. There is no `UPDATE requests SET title` in the product, so a
   * 60,000-character heading would have been permanent.
   */
  it("refuses a title longer than the notice's heading can be", async () => {
    await expect(
      createRequest(BUYER, {
        orgId: ORG_BUYER,
        type: "RFQ",
        title: "x".repeat(201),
        description: "Bounded scope, unbounded heading — which is the defect 0033 closes.",
        inviteOnly: false,
      }),
    ).rejects.toThrow(/at most 200 characters/);
    // And the blank case through the same function, so the lower bound is not only the action's.
    await expect(
      createRequest(BUYER, {
        orgId: ORG_BUYER,
        type: "RFQ",
        title: "   ",
        description: "A heading nobody chose is the thing the ruling on this field was about.",
        inviteOnly: false,
      }),
    ).rejects.toThrow(/needs a title/);
  });

  it("refuses the same title at the database, with the library's check out of the way", async () => {
    /*
     * THE MUTATION PROOF for `requests_title_states_something`. `requireTitle` is a sentence in
     * front of the gate and not the gate, so the constraint is asked directly — and then dropped,
     * to watch the forbidden row land. Without the second half this test would pass just as well
     * against a database that has no constraint at all, which is the whole failure mode the
     * two-layer arrangement invites.
     */
    const row = (title: string) =>
      admin.query(
        `INSERT INTO requests (org_id, type, title, description, invite_only)
         VALUES ($1, 'RFQ', $2, 'A scope that satisfies 0028.', false)`,
        [ORG_BUYER, title],
      );
    await expect(row("x".repeat(201))).rejects.toMatchObject({ code: "23514" });
    await expect(row("   ")).rejects.toMatchObject({ code: "23514" });

    await admin.query("ALTER TABLE requests DROP CONSTRAINT requests_title_states_something");
    try {
      await row("x".repeat(201));
      const { rows } = await admin.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM requests WHERE length(btrim(title)) > 200",
      );
      // The forbidden thing succeeded, so the constraint is what was refusing it.
      expect(rows[0]?.n).toBe(1);
    } finally {
      await admin.query("DELETE FROM requests WHERE length(btrim(title)) > 200");
      await admin.query(
        `ALTER TABLE requests ADD CONSTRAINT requests_title_states_something
           CHECK (length(btrim(title)) BETWEEN 1 AND 200)`,
      );
    }
  });

  it("refuses a conversion that states no scope, rather than reusing the RFI's", async () => {
    /*
     * The inherited scope was the first implementation and it was wrong. The only `UPDATE requests`
     * statements in the product are `SET status`, so neither `title` nor `description` can be
     * changed by any surface — an inherited scope is permanent on the tender it becomes, and the
     * buyer would discover that after publishing. An RFI asks what is possible; the tender asks for
     * a price on what the answers showed is. Different questions, so the tender states its own.
     */
    const rfi = await openRfi();
    await expect(
      convertToTender(BUYER, ORG_BUYER, {
        rfiId: rfi.id,
        type: "RFQ",
        title: "Route optimisation, tendered",
        description: "   ",
      }),
    ).rejects.toThrow(/needs a scope/);
  });

  it("gives the tender the scope it was handed, not the RFI's", async () => {
    const rfi = await openRfi();
    const { tender } = await convertToTender(BUYER, ORG_BUYER, {
      rfiId: rfi.id,
      type: "RFQ",
      title: "Route optimisation, tendered",
      description: "Licences and integration for 40 vehicles, priced per vehicle per month.",
    });
    expect(tender.description).toBe(
      "Licences and integration for 40 vehicles, priced per vehicle per month.",
    );
    expect(tender.description).not.toBe(rfi.description);
    // Visibility still comes across: it is a decision the RFI made and the tender can still change
    // until the pack is published, which is the asymmetry worth pinning.
    expect(tender.invite_only).toBe(rfi.invite_only);
  });
});
