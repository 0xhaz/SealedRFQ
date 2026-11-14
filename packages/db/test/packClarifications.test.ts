import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/**
 * The clarification register: the question-and-answer channel that runs beside a live tender.
 *
 * Two properties carry the whole file. **Equal disclosure** — an answer reaches every bidder at the
 * same moment or no bidder at all, because a private reply to one bidder is an unequal advantage.
 * And **anonymity of the asker** — routing a question to whoever can answer it must not reveal who
 * asked, not to the other bidders and not to the buyer either, because a buyer who knows which
 * bidder is confused knows something about that bidder's bid.
 *
 * Seeding and the negative assertions go through the privileged pool. Asserting "it was not
 * written" through the application pool passes whether or not the row exists, because row-level
 * security hides it either way, which is a test that cannot fail.
 *
 * Every organization here is non-discoverable, as in `test/counterparty.test.ts`: a discoverable
 * fixture organization makes the uninvited-stranger cases prove nothing.
 */

const { askClarification, answerClarification, clarificationsFor, publishClarifications } =
  await import("../src/packClarifications.js");
const { PackError } = await import("../src/packs.js");
const { pool, withTenant } = await import("../src/index.js");

const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq",
});

/**
 * A second pool, opened as the login role itself rather than through `withTenant`.
 *
 * The withholding of `asked_by_org` is a column privilege, so the only test that can observe it is
 * one that asks the role for the column directly. Everything that goes through `withTenant` reaches
 * the register through an accessor that names its columns, and an accessor cannot demonstrate the
 * absence of a privilege.
 */
const app = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ?? "postgres://sealedrfq_app:localdev@localhost:5433/sealedrfq",
});

const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) console.warn("\n  skipping clarification tests: no database at localhost:5433\n");
const withDb = reachable ? describe : describe.skip;

const BUYER = "11111111-1111-1111-1111-111111111111";
const SUPPLIER = "22222222-2222-2222-2222-222222222222";
/** A second invited bidder, so "every answered entry at once" spans more than one asker. */
const RIVAL = "22222222-2222-2222-2222-222222222223";
const STRANGER = "33333333-3333-3333-3333-333333333333";
const ORG = "aaaaaaaa-0000-0000-0000-000000000001";
const SUPPLIER_ORG = "aaaaaaaa-0000-0000-0000-000000000002";
const RIVAL_ORG = "aaaaaaaa-0000-0000-0000-000000000004";
const STRANGER_ORG = "aaaaaaaa-0000-0000-0000-000000000003";
const REQUEST = "bbbbbbbb-0000-0000-0000-000000000001";
/** A second tender of the same buyer's, to which nobody is invited. */
const OTHER_REQUEST = "bbbbbbbb-0000-0000-0000-000000000002";

const askedBy = async (id: string) => {
  const { rows } = await admin.query("SELECT asked_by_org FROM clarifications WHERE id = $1", [id]);
  return rows[0]?.asked_by_org as string | undefined;
};

const stored = async (id: string) => {
  const { rows } = await admin.query(
    "SELECT answer, answered_at, published_at FROM clarifications WHERE id = $1",
    [id],
  );
  return rows[0] as
    | { answer: string | null; answered_at: Date | null; published_at: Date | null }
    | undefined;
};

const rowCount = async () => {
  const { rows } = await admin.query("SELECT count(*) AS n FROM clarifications");
  return Number(rows[0].n);
};

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE clarifications, pack_versions, addenda, pack_documents, request_responses,
             request_invitations, requests, memberships, organizations, users
      RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${BUYER}','u_buyer'), ('${SUPPLIER}','u_supplier'), ('${RIVAL}','u_rival'),
      ('${STRANGER}','u_stranger');
    INSERT INTO organizations (id, name, clerk_org_id, discoverable) VALUES
      ('${ORG}','Northwind','o_buyer', false),
      ('${SUPPLIER_ORG}','Quiet Supplier','o_supplier', false),
      ('${STRANGER_ORG}','Unrelated Co','o_stranger', false),
      ('${RIVAL_ORG}','Rival Haulage','o_rival', false);
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${ORG}','${BUYER}','org:admin'),
      ('${SUPPLIER_ORG}','${SUPPLIER}','org:admin'),
      ('${RIVAL_ORG}','${RIVAL}','org:admin'),
      ('${STRANGER_ORG}','${STRANGER}','org:admin');
    INSERT INTO requests (id, org_id, type, status, title, description) VALUES
      ('${REQUEST}','${ORG}','RFQ','open','Cold chain haulage','Refrigerated haulage, Rotterdam to Lyon, weekly.'),
      ('${OTHER_REQUEST}','${ORG}','RFQ','open','Warehouse racking','Racking for a 6,000 pallet bay.');
    INSERT INTO request_invitations (request_id, org_id) VALUES
      ('${REQUEST}','${SUPPLIER_ORG}'), ('${REQUEST}','${RIVAL_ORG}');
  `);
});

afterAll(async () => {
  await admin.end();
  await app.end();
  await pool.end();
});

withDb("asking a clarification", () => {
  it("records a question from an invited supplier", async () => {
    const { id } = await askClarification(SUPPLIER, SUPPLIER_ORG, {
      requestId: REQUEST,
      question: "Is the 4am collection window negotiable?",
    });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await rowCount()).toBe(1);
  });

  /**
   * The asker is stored. "Anonymous" here means the application role cannot read it, not that the
   * platform does not know — an unattributable question could not be rate-limited, and a register
   * nobody is accountable for is a channel for abuse.
   */
  it("stores the asker even though nothing can read it back", async () => {
    const { id } = await askClarification(SUPPLIER, SUPPLIER_ORG, {
      requestId: REQUEST,
      question: "Which depot takes the returns?",
    });
    expect(await askedBy(id)).toBe(SUPPLIER_ORG);
  });

  it("refuses a question from an organisation that cannot see the request", async () => {
    await expect(
      askClarification(STRANGER, STRANGER_ORG, {
        requestId: REQUEST,
        question: "What is the budget?",
      }),
    ).rejects.toThrow(PackError);
    expect(await rowCount()).toBe(0);
  });

  /**
   * And not from the buyer either. The channel is bidder-to-buyer by construction: a buyer sitting
   * in the asker's seat could plant a question, and because the register withholds the asker from
   * everyone, nothing in it could distinguish the planted question from a real one.
   */
  it("refuses a question from the buying organisation itself", async () => {
    await expect(
      askClarification(BUYER, ORG, { requestId: REQUEST, question: "Shall I answer myself?" }),
    ).rejects.toThrow(PackError);
    expect(await rowCount()).toBe(0);
  });

  it("refuses a question about a tender nobody was invited to", async () => {
    await expect(
      askClarification(SUPPLIER, SUPPLIER_ORG, {
        requestId: OTHER_REQUEST,
        question: "Is this one open?",
      }),
    ).rejects.toThrow(PackError);
    expect(await rowCount()).toBe(0);
  });

  it("refuses a blank question", async () => {
    await expect(
      askClarification(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, question: "   " }),
    ).rejects.toThrow(PackError);
    expect(await rowCount()).toBe(0);
  });

  /**
   * From untyped JavaScript, which is where this package is called from. A missing field must be a
   * refusal from the refusal path and not a `TypeError` thrown before the transaction opens, which
   * no error mapping downstream would recognise.
   */
  it("refuses a question that is not text", async () => {
    const bad = { requestId: REQUEST } as unknown as { requestId: string; question: string };
    await expect(askClarification(SUPPLIER, SUPPLIER_ORG, bad)).rejects.toThrow(PackError);
  });

  it("refuses a request id that is not an id", async () => {
    const bad = { question: "hello" } as unknown as { requestId: string; question: string };
    await expect(askClarification(SUPPLIER, SUPPLIER_ORG, bad)).rejects.toThrow(PackError);
  });
});

withDb("answering a clarification", () => {
  const ask = (user = SUPPLIER, org = SUPPLIER_ORG, question = "Is 4am negotiable?") =>
    askClarification(user, org, { requestId: REQUEST, question });

  it("records the answer and leaves it undisclosed", async () => {
    const { id } = await ask();
    await answerClarification(BUYER, ORG, { id, answer: "The window is fixed by the depot." });
    const row = await stored(id);
    expect(row?.answer).toBe("The window is fixed by the depot.");
    expect(row?.answered_at).toBeInstanceOf(Date);
    expect(row?.published_at).toBeNull();
  });

  it("refuses an answer from the organisation that asked", async () => {
    const { id } = await ask();
    await expect(
      answerClarification(SUPPLIER, SUPPLIER_ORG, { id, answer: "I will answer my own question." }),
    ).rejects.toThrow(PackError);
    expect((await stored(id))?.answer).toBeNull();
  });

  it("refuses an answer from an organisation with no part in the tender", async () => {
    const { id } = await ask();
    await expect(
      answerClarification(STRANGER, STRANGER_ORG, { id, answer: "Mine now." }),
    ).rejects.toThrow(PackError);
    expect((await stored(id))?.answer).toBeNull();
  });

  it("refuses to rewrite an answer that has been disclosed", async () => {
    const { id } = await ask();
    await answerClarification(BUYER, ORG, { id, answer: "Fixed by the depot." });
    await publishClarifications(BUYER, ORG, REQUEST);
    await expect(
      answerClarification(BUYER, ORG, { id, answer: "Actually, it is negotiable." }),
    ).rejects.toThrow(PackError);
    expect((await stored(id))?.answer).toBe("Fixed by the depot.");
  });

  it("refuses an answer that is not text", async () => {
    const { id } = await ask();
    const bad = { id } as unknown as { id: string; answer: string };
    await expect(answerClarification(BUYER, ORG, bad)).rejects.toThrow(PackError);
    expect((await stored(id))?.answer).toBeNull();
  });

  it("refuses an answer to a clarification that does not exist", async () => {
    await expect(
      answerClarification(BUYER, ORG, {
        id: "cccccccc-0000-0000-0000-00000000000f",
        answer: "To nobody.",
      }),
    ).rejects.toThrow(PackError);
  });
});

withDb("disclosing the register", () => {
  const ask = (user: string, org: string, question: string) =>
    askClarification(user, org, { requestId: REQUEST, question });

  it("hides an answered but unpublished entry from suppliers", async () => {
    const { id } = await ask(SUPPLIER, SUPPLIER_ORG, "Is 4am negotiable?");
    await answerClarification(BUYER, ORG, { id, answer: "Fixed by the depot." });

    // Not even from the organisation that asked it: an answer held by one bidder before the others
    // is the unequal advantage the separation of answering from disclosing exists to prevent.
    expect(await clarificationsFor(SUPPLIER, SUPPLIER_ORG, REQUEST)).toEqual([]);
    expect(await clarificationsFor(RIVAL, RIVAL_ORG, REQUEST)).toEqual([]);
  });

  it("shows the buyer its own unpublished answers", async () => {
    const { id } = await ask(SUPPLIER, SUPPLIER_ORG, "Is 4am negotiable?");
    await answerClarification(BUYER, ORG, { id, answer: "Fixed by the depot." });
    const rows = await clarificationsFor(BUYER, ORG, REQUEST);
    expect(rows).toEqual([
      {
        id,
        question: "Is 4am negotiable?",
        answer: "Fixed by the depot.",
        publishedAt: null,
      },
    ]);
  });

  it("discloses every answered entry at once", async () => {
    const mine = await ask(SUPPLIER, SUPPLIER_ORG, "Is 4am negotiable?");
    const theirs = await ask(RIVAL, RIVAL_ORG, "Are pallets returnable?");
    await answerClarification(BUYER, ORG, { id: mine.id, answer: "Fixed by the depot." });
    await answerClarification(BUYER, ORG, { id: theirs.id, answer: "Yes, within 14 days." });

    expect(await publishClarifications(BUYER, ORG, REQUEST)).toEqual({ published: 2 });

    for (const [user, org] of [
      [SUPPLIER, SUPPLIER_ORG],
      [RIVAL, RIVAL_ORG],
    ] as const) {
      const rows = await clarificationsFor(user, org, REQUEST);
      expect(rows.map((r) => r.answer)).toEqual(["Fixed by the depot.", "Yes, within 14 days."]);
    }
  });

  it("stamps one disclosure time on the whole batch", async () => {
    const mine = await ask(SUPPLIER, SUPPLIER_ORG, "Is 4am negotiable?");
    const theirs = await ask(RIVAL, RIVAL_ORG, "Are pallets returnable?");
    await answerClarification(BUYER, ORG, { id: mine.id, answer: "Fixed." });
    await answerClarification(BUYER, ORG, { id: theirs.id, answer: "Yes." });
    await publishClarifications(BUYER, ORG, REQUEST);

    const { rows } = await admin.query<{ n: string }>(
      "SELECT count(DISTINCT published_at) AS n FROM clarifications WHERE published_at IS NOT NULL",
    );
    expect(Number(rows[0].n)).toBe(1);
  });

  it("leaves an unanswered entry unpublished when publishing", async () => {
    const answered = await ask(SUPPLIER, SUPPLIER_ORG, "Is 4am negotiable?");
    const open = await ask(RIVAL, RIVAL_ORG, "Are pallets returnable?");
    await answerClarification(BUYER, ORG, { id: answered.id, answer: "Fixed by the depot." });

    expect(await publishClarifications(BUYER, ORG, REQUEST)).toEqual({ published: 1 });
    expect((await stored(open.id))?.published_at).toBeNull();

    // And the bidders see only the answered one — a question with no answer disclosed to everyone
    // would tell every rival what one of them is unsure about, for nothing in return.
    const rows = await clarificationsFor(RIVAL, RIVAL_ORG, REQUEST);
    expect(rows.map((r) => r.id)).toEqual([answered.id]);
  });

  it("publishes nothing when nothing has been answered", async () => {
    await ask(SUPPLIER, SUPPLIER_ORG, "Is 4am negotiable?");
    expect(await publishClarifications(BUYER, ORG, REQUEST)).toEqual({ published: 0 });
  });

  it("refuses to disclose the register of a tender that is not the caller's", async () => {
    const { id } = await ask(SUPPLIER, SUPPLIER_ORG, "Is 4am negotiable?");
    await answerClarification(BUYER, ORG, { id, answer: "Fixed." });
    await expect(publishClarifications(SUPPLIER, SUPPLIER_ORG, REQUEST)).rejects.toThrow(PackError);
    await expect(publishClarifications(STRANGER, STRANGER_ORG, REQUEST)).rejects.toThrow(PackError);
    expect((await stored(id))?.published_at).toBeNull();
  });

  it("shows a stranger nothing, disclosed or not", async () => {
    const { id } = await ask(SUPPLIER, SUPPLIER_ORG, "Is 4am negotiable?");
    await answerClarification(BUYER, ORG, { id, answer: "Fixed." });
    await publishClarifications(BUYER, ORG, REQUEST);
    expect(await clarificationsFor(STRANGER, STRANGER_ORG, REQUEST)).toEqual([]);
  });

  it("returns nothing for a request id that is not an id", async () => {
    expect(await clarificationsFor(BUYER, ORG, "not-a-uuid")).toEqual([]);
  });
});

withDb("the asker is withheld", () => {
  /**
   * The brief's assertion, and the reason it is over `JSON.stringify` rather than over one field.
   *
   * This codebase has already shipped one anonymity leak of exactly this shape: a value was
   * withheld from its own field while something derived from it was returned alongside, so the
   * withheld value was recoverable from the reply. So the whole serialised reply is searched, not
   * the field that was supposed to hold it.
   */
  it("never returns who asked, to the buyer or to anyone", async () => {
    const { id } = await askClarification(SUPPLIER, SUPPLIER_ORG, {
      requestId: REQUEST,
      question: "Is 4am negotiable?",
    });
    await answerClarification(BUYER, ORG, { id, answer: "Fixed by the depot." });
    await publishClarifications(BUYER, ORG, REQUEST);

    for (const [user, org] of [
      [BUYER, ORG],
      [SUPPLIER, SUPPLIER_ORG],
      [RIVAL, RIVAL_ORG],
    ] as const) {
      const rows = await clarificationsFor(user, org, REQUEST);
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain(SUPPLIER_ORG);
      expect(Object.keys(rows[0])).not.toContain("asked_by_org");
      // Nor under any other spelling, and nor anything the asker could be derived from: the whole
      // key set is asserted, so a field added later is a failure here before it is a disclosure.
      expect(Object.keys(rows[0]).sort()).toEqual(["answer", "id", "publishedAt", "question"]);
    }
  });

  /**
   * The durable half of the claim, and the only test that can fail for the right reason.
   *
   * The accessor above names its columns, so it would withhold the asker even with the privilege
   * granted — two independent layers. This one observes the layer the brief calls for: the login
   * role holds no SELECT on `asked_by_org`, so no query it can write returns the column, including
   * a future one written by somebody who has not read this file.
   */
  it("refuses the application role any read of asked_by_org", async () => {
    await expect(app.query("SELECT asked_by_org FROM clarifications")).rejects.toMatchObject({
      code: "42501",
    });
    // Discriminating: the refusal above must be about the column and not about the table, which
    // the role can read.
    await expect(app.query("SELECT id, question FROM clarifications")).resolves.toBeDefined();
    // And `SELECT *` expands to every column, so it is refused too — there is no spelling of the
    // wildcard that quietly includes the asker.
    await expect(app.query("SELECT * FROM clarifications")).rejects.toMatchObject({
      code: "42501",
    });
  });
});

withDb("a disclosed clarification outlives its tender's deletion", () => {
  /**
   * 0022 drew this line for the pack and gave the reason: publication is the moment a record
   * becomes a representation other organisations have relied on, and a buyer who can delete the
   * record can rewrite what it told them after the fact. A disclosed answer is such a record. Note
   * no pack is published in these two tests, deliberately — 0022's own RESTRICT would otherwise
   * refuse the delete and this would prove nothing about the register.
   */
  it("refuses to delete a tender whose register has been disclosed", async () => {
    const { id } = await askClarification(SUPPLIER, SUPPLIER_ORG, {
      requestId: REQUEST,
      question: "Is 4am negotiable?",
    });
    await answerClarification(BUYER, ORG, { id, answer: "Fixed." });
    await publishClarifications(BUYER, ORG, REQUEST);

    await expect(
      withTenant(BUYER, ORG, (q) => q.query("DELETE FROM requests WHERE id = $1", [REQUEST])),
    ).rejects.toMatchObject({ code: "23001" });
    expect(await rowCount()).toBe(1);
  });

  /** And the cost of drawing it there: an undisclosed register is still a draft, and goes. */
  it("lets a tender with an undisclosed register be deleted", async () => {
    const { id } = await askClarification(SUPPLIER, SUPPLIER_ORG, {
      requestId: REQUEST,
      question: "Is 4am negotiable?",
    });
    await answerClarification(BUYER, ORG, { id, answer: "Fixed." });
    await withTenant(BUYER, ORG, (q) => q.query("DELETE FROM requests WHERE id = $1", [REQUEST]));
    expect(await rowCount()).toBe(0);
  });
});

/**
 * The three rules 0024 states in prose and nothing was holding.
 *
 * Each is a claim about a privilege or a policy term rather than about a function, so no call
 * through an accessor can observe it: the accessor would have to be *trying* to break the rule. So
 * these go through `withTenant` with raw SQL, which is the closest thing to the statement somebody
 * writes next year without reading the migration — and the only shape of test that fails when the
 * privilege or the term is removed.
 */
withDb("the rules the grants and the write policy make, not the accessors", () => {
  /**
   * A forged asker is the one failure in this table that is undetectable after the fact, by
   * construction: `asked_by_org` cannot be read back by the application, so nothing downstream will
   * ever contradict a question filed under a rival's name. Anonymity and attribution therefore have
   * to be got right in the same statement — the INSERT policy's `asked_by_org = app.active_org()`
   * is the only moment either can be checked, and this is the only test that observes it.
   *
   * The rejection is not the property. The absence of the row is, so the privileged count is
   * asserted too: a refusal that still wrote would be a forged attribution nobody could find.
   */
  it("refuses a question filed under another organisation's name", async () => {
    await expect(
      withTenant(SUPPLIER, SUPPLIER_ORG, (q) =>
        q.query(
          `INSERT INTO clarifications (id, request_id, asked_by_org, question)
           VALUES ($1, $2, $3, $4)`,
          ["cccccccc-0000-0000-0000-0000000000a1", REQUEST, RIVAL_ORG, "Asked in a rival's name."],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await rowCount()).toBe(0);
  });

  /**
   * A question is not edited after it is asked. The buyer answers it; rewriting what was asked
   * would let the buyer publish a register in which a bidder's question has become the question the
   * buyer would rather have been asked, and the bidder could not prove otherwise — it cannot see
   * its own row until the register is disclosed.
   *
   * Withheld as a privilege and not as a policy, so the buyer's own session is the right place to
   * try it: this session satisfies `clarifications_owner_answers` in every respect and is still
   * refused, because there is no `UPDATE (question)` grant.
   */
  it("refuses the application role any write of question", async () => {
    const { id } = await askClarification(SUPPLIER, SUPPLIER_ORG, {
      requestId: REQUEST,
      question: "Is 4am negotiable?",
    });
    await expect(
      withTenant(BUYER, ORG, (q) =>
        q.query("UPDATE clarifications SET question = $2 WHERE id = $1", [
          id,
          "A question nobody asked.",
        ]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    const { rows } = await admin.query("SELECT question FROM clarifications WHERE id = $1", [id]);
    expect(rows[0].question).toBe("Is 4am negotiable?");
  });

  /**
   * `addendum_id` is granted in neither direction, which is the column-grant rule applied to
   * writing: the instrument that links an answer to an addendum is not in this task's accessors, so
   * the privilege to write it belongs to the migration that builds that instrument. Until then a
   * statement that sets it is refused rather than quietly recording a link nothing maintains.
   *
   * Both directions, because the migration claims both. The addendum is seeded for real, with
   * privilege, rather than fabricated: a column privilege is checked before the statement runs, so
   * a made-up id would be refused by the composite foreign key the moment the grant was added, and
   * the mutated run would then "fail" on a foreign key rather than on the write landing — a second
   * layer standing in front of the rule under test, proving nothing about it.
   */
  it("refuses the application role any write of addendum_id", async () => {
    const { id } = await askClarification(SUPPLIER, SUPPLIER_ORG, {
      requestId: REQUEST,
      question: "Is 4am negotiable?",
    });
    const ADDENDUM = "dddddddd-0000-0000-0000-0000000000a1";
    await admin.query(
      `INSERT INTO addenda (id, request_id, org_id, number, summary, issued_by)
       VALUES ($1, $2, $3, 1, 'The collection window moved.', $4)`,
      [ADDENDUM, REQUEST, ORG, BUYER],
    );
    await expect(
      withTenant(BUYER, ORG, (q) =>
        q.query("UPDATE clarifications SET addendum_id = $2 WHERE id = $1", [id, ADDENDUM]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenant(SUPPLIER, SUPPLIER_ORG, (q) =>
        q.query(
          `INSERT INTO clarifications (id, request_id, asked_by_org, question, addendum_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            "cccccccc-0000-0000-0000-0000000000a2",
            REQUEST,
            SUPPLIER_ORG,
            "Asked with an addendum attached.",
            ADDENDUM,
          ],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    const { rows } = await admin.query("SELECT addendum_id FROM clarifications WHERE id = $1", [
      id,
    ]);
    expect(rows[0].addendum_id).toBeNull();
  });
});
