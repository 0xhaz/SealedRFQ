import { STANDARD_RUBRIC, hashRubric, hashScoringRubric } from "@sealedrfq/shared";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/index.js";
import { publishPack } from "../src/packs.js";
import { publicTenderRubric } from "../src/publicPack.js";
import { TenderRubricStoreError, setTenderRubric, tenderRubric } from "../src/tenderRubric.js";

/**
 * A tender's own scoring rubric, and the moment it stops being changeable.
 *
 * WHY THE LOCK IS THE LOAD-BEARING TEST HERE. `publishPack` fixes the documents, the deadline and
 * the rubric as one hash; bidders price against that root; and the tender commits `rubricHash` on
 * chain, where nothing can change it. A buyer who edited the rubric afterwards would produce a
 * workspace that disagrees with the chain about what the bids were scored against — and the
 * evaluator would hash the new rubric, find it does not match, and report `verified: false`, which
 * reads as "the criteria could not be confirmed" rather than "the buyer changed them". The refusal
 * has to happen at the write, where it can say which.
 *
 * AGAINST A REAL POSTGRES, because the lock is a trigger and the shape is a CHECK. A mock passes
 * with both deleted.
 */

const ADMIN =
  process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq_test";
const admin = new pg.Pool({ connectionString: ADMIN });
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) {
  console.warn("\n  skipping tender rubric tests: no database at localhost:5433\n");
}
const withDb = reachable ? describe : describe.skip;

const BUYER = "11111111-1111-4111-8111-111111111111";
const STRANGER = "22222222-2222-4222-8222-222222222222";
const ORG_BUYER = "aaaaaaaa-0000-4000-8000-000000000001";
const ORG_STRANGER = "aaaaaaaa-0000-4000-8000-000000000002";
const DRAFT = "bbbbbbbb-0000-4000-8000-000000000001";
const PUBLISHED = "bbbbbbbb-0000-4000-8000-000000000002";

const ROOT = `0x${"1".repeat(64)}`;
const RUBRIC_HASH = `0x${"7".repeat(64)}`;

/** A well-formed v2 rubric over the measurable criteria. */
const rubric = (price = 5000, delivery = 3000, quality = 2000) => ({
  schema: "sealedrfq.rubric.v2",
  version: 1,
  criteria: [
    { id: "price", label: "Price", weightBps: price, direction: "lower_is_better" },
    { id: "delivery", label: "Delivery time", weightBps: delivery, direction: "lower_is_better" },
    { id: "quality", label: "Track record", weightBps: quality, direction: "higher_is_better" },
  ],
});

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE pack_versions, pack_documents, addenda, request_responses, request_invitations,
             documents, requests, memberships, organizations, users RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${BUYER}','u_buyer'), ('${STRANGER}','u_stranger');
    INSERT INTO organizations (id, name, clerk_org_id) VALUES
      ('${ORG_BUYER}','Northwind','org_buyer'), ('${ORG_STRANGER}','Eastwind','org_stranger');
    INSERT INTO memberships (org_id, user_id) VALUES
      ('${ORG_BUYER}','${BUYER}'), ('${ORG_STRANGER}','${STRANGER}');
    INSERT INTO requests (id, org_id, type, status, title, description, invite_only, rubric) VALUES
      -- Openly advertised, which is what makes its criteria servable: app.pack_is_public is the
      -- gate, and an invite-only tender publishes no public notice to serve them at.
      ('${DRAFT}','${ORG_BUYER}','RFP','draft','Unpublished','Still being assembled.', false, NULL),
      -- Seeded WITH a rubric, at insert time, which the trigger permits because it fires only
      -- BEFORE UPDATE OF rubric. A published tender whose rubric were null would make "refuses to
      -- clear it" vacuous: null to null is not a change and the trigger rightly allows it.
      ('${PUBLISHED}','${ORG_BUYER}','RFP','open','Published','Bidding is open.', false,
       '${JSON.stringify(rubric(4000, 4000, 2000))}'::jsonb);
    INSERT INTO pack_versions
      (request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash, addendum_id) VALUES
      ('${PUBLISHED}','${ORG_BUYER}',1,'${ROOT}', now() + interval '7 days','${RUBRIC_HASH}', NULL);
  `);
});

afterAll(async () => {
  await admin.end().catch(() => {});
  await pool.end().catch(() => {});
});

withDb("before the pack is published", () => {
  it("stores a rubric and reads it back", async () => {
    await setTenderRubric(BUYER, ORG_BUYER, DRAFT, rubric());
    const back = (await tenderRubric(BUYER, ORG_BUYER, DRAFT)) as ReturnType<typeof rubric>;
    expect(back.schema).toBe("sealedrfq.rubric.v2");
    expect(back.criteria.map((c) => c.weightBps)).toEqual([5000, 3000, 2000]);
  });

  /**
   * NULL IS THE STANDARD WEIGHTS AND NOT A GAP. Every tender published before this column existed
   * committed the v1 hash over the three standard weights, and a request with no rubric still does.
   * The default has to stay reachable or clearing a rubric would be a one-way door.
   */
  it("starts null, and can be cleared back to null", async () => {
    expect(await tenderRubric(BUYER, ORG_BUYER, DRAFT)).toBeNull();
    await setTenderRubric(BUYER, ORG_BUYER, DRAFT, rubric());
    expect(await tenderRubric(BUYER, ORG_BUYER, DRAFT)).not.toBeNull();
    await setTenderRubric(BUYER, ORG_BUYER, DRAFT, null);
    expect(await tenderRubric(BUYER, ORG_BUYER, DRAFT)).toBeNull();
  });

  it("refuses a document that is not a v2 rubric", async () => {
    // The backstop, not the validation: `checkPublishable` in @sealedrfq/shared is what a caller
    // runs. This is what stops a script writing an arbitrary object into a column the evaluator
    // will later hash as a commitment.
    await expect(
      setTenderRubric(BUYER, ORG_BUYER, DRAFT, { schema: "something.else" }),
    ).rejects.toThrow(TenderRubricStoreError);
    await expect(setTenderRubric(BUYER, ORG_BUYER, DRAFT, { criteria: [] })).rejects.toThrow(
      /sealedrfq\.rubric\.v2/,
    );
  });

  it("is not settable on another organisation's tender", async () => {
    await expect(setTenderRubric(STRANGER, ORG_STRANGER, DRAFT, rubric())).rejects.toThrow(
      TenderRubricStoreError,
    );
    // Non-vacuous: the owner can, and the stranger reads nothing.
    await setTenderRubric(BUYER, ORG_BUYER, DRAFT, rubric());
    expect(await tenderRubric(STRANGER, ORG_STRANGER, DRAFT)).toBeNull();
    expect(await tenderRubric(BUYER, ORG_BUYER, DRAFT)).not.toBeNull();
  });
});

withDb("once the pack is published", () => {
  /**
   * THE LOCK. A published pack fixes the rubric into a manifest root that bidders price against, and
   * the tender's `rubricHash` is in contract storage where nothing can change it. Editing the
   * column afterwards would make the workspace disagree with the chain about what was scored.
   */
  it("refuses to change the rubric, and says why", async () => {
    await expect(setTenderRubric(BUYER, ORG_BUYER, PUBLISHED, rubric())).rejects.toThrow(
      /pack is published/,
    );
    await expect(setTenderRubric(BUYER, ORG_BUYER, PUBLISHED, rubric())).rejects.toThrow(
      /contract storage/,
    );
  });

  it("refuses to clear it either", async () => {
    // Clearing is a change: it would move the tender from its published criteria back to the
    // standard weights, which is a different commitment from the one on chain.
    await expect(setTenderRubric(BUYER, ORG_BUYER, PUBLISHED, null)).rejects.toThrow(
      /pack is published/,
    );
  });

  /**
   * AND A NO-OP IS NOT A CHANGE. Writing the identical document back touches nothing, so the trigger
   * lets it through — `IS DISTINCT FROM` and not "was this column in the UPDATE list". This is
   * asserted rather than assumed because the first version of the test above passed for exactly
   * this reason, against a fixture whose rubric was null: null to null is a no-op and was never
   * being refused.
   */
  it("allows writing the same rubric back, which changes nothing", async () => {
    await expect(
      setTenderRubric(BUYER, ORG_BUYER, PUBLISHED, rubric(4000, 4000, 2000)),
    ).resolves.toBeUndefined();
  });

  it("refuses the migration role too, because the trigger is not a policy", async () => {
    await expect(
      admin.query("UPDATE requests SET rubric = $2 WHERE id = $1", [
        PUBLISHED,
        JSON.stringify(rubric()),
      ]),
    ).rejects.toThrow(/pack is published/);
  });

  it("does not block an unrelated update to the same row", async () => {
    // The trigger is `BEFORE UPDATE OF rubric`, so editing a title on a published tender is
    // untouched. A lock that froze the whole row would be a different and much larger rule.
    await admin.query("UPDATE requests SET title = 'Renamed' WHERE id = $1", [PUBLISHED]);
    const { rows } = await admin.query("SELECT title FROM requests WHERE id = $1", [PUBLISHED]);
    expect(rows[0].title).toBe("Renamed");
  });
});

withDb("the hash the pack commits is the hash of what is published", () => {
  /**
   * THE INVARIANT THE WHOLE FEATURE RESTS ON, END TO END IN POSTGRES.
   *
   * Three values have to be one value: what `publishPack` hashes into the manifest root, what the
   * create parameters put into contract storage, and what the route serves for the evaluator to
   * re-hash. If any pair disagrees, the evaluator reports "the criteria could not be confirmed",
   * recommends nobody, and `RFQRegistry.award` reverts on the missing attestation — a tender with
   * no exit but `closeNoAward`. Each pair is cheap to get right and silent when wrong, which is
   * exactly the shape of defect worth a test that uses the real functions rather than mocks.
   *
   * The chain's half is the third: `buildCreateParams` passes `pack.rubricHash` straight through,
   * which `apps/web/test/publishParams.test.ts` pins. This covers the two that live here.
   */
  const DOC = "dddddddd-0000-4000-8000-00000000000a";

  const publishable = async () => {
    // `publishPack` refuses a pack with no documents, so the draft gets one.
    await admin.query(
      `INSERT INTO pack_documents
         (id, request_id, org_id, kind, filename, content_sha256, byte_size, media_type)
       VALUES ($1, $2, $3, 'reference', 'spec.pdf', $4, 1024, 'application/pdf')`,
      [DOC, DRAFT, ORG_BUYER, "a".repeat(64)],
    );
  };

  it("publishes the tender's own rubric hash, and serves the document that produces it", async () => {
    await publishable();
    const own = rubric(7000, 2000, 1000);
    await setTenderRubric(BUYER, ORG_BUYER, DRAFT, own);

    // What the application would compute at publication, from the stored rubric.
    const committed = hashRubric(own as never);
    await publishPack(BUYER, ORG_BUYER, {
      requestId: DRAFT,
      deadlineAt: new Date(Date.now() + 7 * 86_400_000),
      rubricHash: committed,
    });

    // 1. The pack recorded it, lower-cased, as the version bidders price against.
    const { rows } = await admin.query(
      "SELECT rubric_hash FROM pack_versions WHERE request_id = $1",
      [DRAFT],
    );
    expect(rows[0].rubric_hash).toBe(committed.toLowerCase());

    // 2. The public route's source serves the document, and it hashes back to the same value.
    const served = await publicTenderRubric(DRAFT);
    expect(served).not.toBeNull();
    expect(hashRubric(served as never)).toBe(committed);
  });

  /**
   * AND THE DEFAULT PATH IS UNCHANGED, which is the half that must not regress: a tender with no
   * rubric commits the standard weights under v1, exactly as every tender published before the
   * column existed. That hash is immutable in contract storage, so breaking it would make every
   * existing tender unawardable.
   */
  it("commits the standard v1 hash for a tender with no rubric, and serves nothing of its own", async () => {
    await publishable();
    const committed = hashScoringRubric(STANDARD_RUBRIC);
    await publishPack(BUYER, ORG_BUYER, {
      requestId: DRAFT,
      deadlineAt: new Date(Date.now() + 7 * 86_400_000),
      rubricHash: committed,
    });

    const { rows } = await admin.query(
      "SELECT rubric_hash FROM pack_versions WHERE request_id = $1",
      [DRAFT],
    );
    expect(rows[0].rubric_hash).toBe(committed.toLowerCase());
    // Null, which the route renders as the standard weights — the thing this hash commits to.
    expect(await publicTenderRubric(DRAFT)).toBeNull();
  });

  it("serves nothing for a tender nobody may read, however its rubric is set", async () => {
    // The gate is `app.pack_is_public`, the same predicate the notice uses. An unpublished draft
    // has no pack, so it is not public and the criteria are not served.
    await setTenderRubric(BUYER, ORG_BUYER, DRAFT, rubric());
    expect(await publicTenderRubric(DRAFT)).toBeNull();
  });
});
