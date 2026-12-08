import type { ChainTenderLink } from "./chainTenders.js";
import { withTenant } from "./index.js";
import { type Addendum, type PackVersion, selectAddenda, selectVersions } from "./packs.js";
import type { RequestStatus, RequestType } from "./requests.js";

/**
 * Every read in this system that happens without an account. All of them, and only these.
 *
 * WHAT THIS FILE IS, AFTER 0031 AND 0032. It is the **notice** and nothing else: the tender's own public
 * facts, the published version history, and the numbered addenda that amended it. The supplier
 * participation design's *access model* table is the whole brief, and it has two columns:
 *
 *   public      — the request (type, title, description, deadline), `pack_versions`, `addenda`
 *   registered  — `pack_documents` and their bytes, and the clarification register
 *
 * with the design's own reasons: "The pack is the thing registration buys", and for the register,
 * "A conversation among participants. A public Q&A about documents nobody public can read is
 * incoherent."
 *
 * The first row of that table was only half true until 0032: the column existed from 0028 and
 * `app.public_tender` named four columns, so a stranger got a title and no requirement. 0032 made it
 * five, which is what turns the gated page 0031 produced into a notice — a supplier can now tell
 * whether a tender is for them before deciding to put their company's name on its participant list.
 *
 * WHAT USED TO BE HERE AND IS NOT. `publicPackDocuments`, `publicClarifications` and
 * `publicPackDocumentBytes` were the anonymous-download model, which the design supersedes by name.
 * There is no sessionless replacement for them and there must not be one: the registered path is
 * `effectivePackDocuments`, `packDocumentBytes` and `clarificationsFor`, which have existed since
 * 0021 and 0024 and already serve a participant, because `registerInterest` writes the
 * `request_invitations` row that `app.invited_to_request` tests and every one of those policies
 * asks. A sessionless reader of either table added back to this file would be re-opening 0031's
 * gate in the one place a reviewer of a policy diff would not look.
 *
 * WHY THE ADDENDA AND THE VERSIONS STAY PUBLIC WHEN THE DOCUMENTS DO NOT. Because a supplier
 * assessing the notice "must be able to see the requirement has moved, even behind a gated pack".
 * Without it they read a description, decide the work is worth pursuing, register, and only then
 * discover an addendum changed what was being asked. The binding apparatus — `describeBinding`, the
 * manifest root — exists to detect a bid priced against a superseded pack; hiding the addendum
 * history would manufacture exactly that staleness and then measure it. 0031 argues this at length,
 * because the asymmetry invites a later reader to "finish the job".
 *
 * So: a tender that is **published** and **not invite-only** has a public notice, and nothing else
 * is public at all. Both halves of that live in `app.pack_is_public`, which 0026's two surviving
 * policies call and which this file does not restate — see "one layer, deliberately" below.
 *
 * WHY THESE FUNCTIONS EXIST AT ALL, rather than a flag on the org-scoped ones. Every reader in this
 * package takes `(userId: string, orgId: string, …)` and `withTenant` refuses a user id that is not
 * a uuid, so there is no spelling of "no account" that type-checks and runs. A nullable parameter on
 * the existing readers would have been the smaller diff and the worse answer: the one difference
 * between an org-scoped read and a public one is the audience, which is the entire security
 * question, and a reader of `packVersions(userId, orgId, requestId)` would have had to check which
 * of its arguments were null to know which audience it was serving. Here the audience is the
 * function's name. Nothing in this file takes a user or an organisation, so no caller can pass one
 * and no caller can forget to.
 *
 * `withTenant(null, null)` is the pattern `recordDownload` already uses and that 0025 argues for at
 * length: a transaction in which every policy that consults the session evaluates to false, which
 * is the correct state for a request with no account behind it. It is not a privileged connection
 * and not a bypass — it is the *least* privileged transaction this process can open, and the only
 * rows it returns are the rows 0026's surviving public terms admit.
 *
 * ONE LAYER, DELIBERATELY. Not one of these functions repeats its entitlement in a WHERE clause:
 * no `invite_only = false`, no `EXISTS (pack_versions)`, no `published_at IS NOT NULL`. That is this
 * package's convention and `effectivePackDocuments` states it — "entitlement is the policy's job …
 * a query that second-guesses it in either direction either hides the pack from the supplier who
 * was invited to bid or shows it to an organisation that was not" — but there is a second reason
 * that matters more here. A copy of the rule in this file would make the test that proves the rule
 * pass with the rule deleted from the database. The proof that the gate is real is a test that
 * **re-creates** `pack_documents_public_pack` and watches a sessionless read return documents; with
 * a filter here as well, that mutation would change nothing observable and the test would be proving
 * its own second layer. Defence in depth is worth having where the layers can be tested apart. Two
 * copies of one rule, in one package, exercised by one test, are not depth — they are a way to not
 * notice that the rule is gone.
 *
 * WHAT A STRANGER MAY SEE, which is the column lists below and nothing wider. 0026 adds no grant and
 * 0031 removes none, so the answer is the column lists 0021 and 0023 wrote for the two tables whose
 * public term survives; `addenda.issued_by` is withdrawn from this role by 0026 and stays withdrawn,
 * precisely because `addenda_public_pack` still admits rows of that table to nobody in particular.
 * The grants on `pack_documents` and `clarifications` are unchanged and now bound what a
 * *participant* may read, which is a different question and the one 0021 and 0024 answer.
 */

/**
 * A uuid, so a malformed id asks about something that cannot exist rather than raising a cast error
 * from inside a transaction. Duplicated from `packs.ts` and `packClarifications.ts` rather than
 * exported from either, for the reason `packClarifications.ts` gives: the pattern is one line and
 * the alternative is widening another module's surface for a constant.
 *
 * It matters more here than there. These functions are reached straight from a url segment typed by
 * a stranger, which is the one input in this system nobody has checked first.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

/**
 * The facts of a tender a stranger may see. Not a `RequestRow`: four of its fields are withheld.
 *
 * `description` is here because of 0032, and it is the field that makes this a notice rather than a
 * gate with a title on it. The access model gives it a row of its own with its own reason — "A
 * supplier must be able to tell whether a tender is for them before spending anything" — and 0028,
 * which created the column and published it to nobody, says adding it to this list "is a separate,
 * deliberate act … because publishing a column is a decision and should not be a side effect of
 * creating one".
 *
 * The four withheld are `org_id`, `parent_rfi_id`, `invite_only` and `created_at`. 0032 states the
 * reason for each; none of them has an argument in the access model, and `org_id` is the one 0026
 * answers at length. A fifth field added here is the same decision again, taken in the migration
 * that widens the function, not in this type.
 *
 * Buyer-authored free text, up to 4,000 characters, served to readers with no account and with no
 * redaction path once published. There is no sanitiser in this repository and this type does not
 * pretend to be one: React escapes interpolated text, so the hazard is a consumer that opts out of
 * that, and `apps/web/test/publicTenderSurface.test.ts` holds the notice page to never doing so.
 */
export type PublicTender = {
  id: string;
  title: string;
  description: string;
  type: RequestType;
  status: RequestStatus;
};

/**
 * The tender itself, or null — "no such tender" and "not advertised to you" being the same answer.
 *
 * Through `app.public_tender` and not through a policy on `requests`, for the two reasons 0026
 * writes out: that table's SELECT is still granted table-wide by 0002, so a policy admitting a row
 * would publish every column it has and every column it is ever given; and `visibleRequests` reads
 * `requests` with no WHERE clause at all, so a permissive policy there would put every openly-
 * advertised tender into every signed-in organisation's inbox. The definer function is the only
 * form that can name five columns and widen nothing else.
 *
 * FIVE SINCE 0032, which added `description`, and the number is not decoration. Both of 0026's
 * reasons are arguments about *columns a later migration adds*, and `description` is one of them —
 * 0028 created it and published it to nobody so that publishing it would be a decision of its own.
 * The statement below names the five rather than selecting `*` from the function, for the same
 * reason the function names them rather than `r.*`, and `test/publicPack.test.ts`'s "serves exactly
 * five columns of a tender, and declares exactly those five" fails on either widening. Whoever
 * makes it six answers 0026's question first: may a stranger see it?
 *
 * Null rather than a refusal, and the same null for a malformed id, an id nothing matches, an
 * invite-only tender and an unpublished one. A stranger must not be able to tell a tender being
 * prepared from a tender that does not exist: a buyer assembling a pack for a contract it has not
 * announced has a commercial interest in nobody knowing it exists, and "that exists but is not
 * published yet" tells them.
 */
export async function publicTender(requestId: string): Promise<PublicTender | null> {
  if (!isUuid(requestId)) return null;
  return withTenant(null, null, async (q) => {
    const { rows } = await q.query<PublicTender>(
      "SELECT id, title, description, type, status FROM app.public_tender($1)",
      [requestId],
    );
    return rows[0] ?? null;
  });
}

/**
 * The on-chain tender a publicly-advertised request became, for a reader with no account.
 *
 * SIX COLUMNS AND NOT `org_id`, which 0040 decides and this only reports: the buying organisation's
 * internal identifier has no business on a public page, and `chain_tenders` is granted table-wide by
 * 0018 so a policy there would have published it along with whatever a later migration adds.
 *
 * WHY A PUBLIC READER NEEDS THIS AT ALL. The notice shows the buyer's settlement record — whether
 * they accepted milestones or let the clock pay, with denominators — and that record is keyed by
 * address because the chain is. The notice has no address without this: `app.public_tender` serves
 * five columns of `requests` and a wallet is in none of them. Publishing it withholds nothing, which
 * is the argument 0040's header makes at length: `RFQCreated` carries the buyer's address on a
 * public chain and any reader can compute the whole record themselves.
 *
 * An ARRAY, oldest first, matching `chainTendersForRequest`, because a request may carry a
 * superseding row on a different registry and `liveLink`'s rule — the newest recording is the live
 * one — has to mean the same thing on both sides of the authentication line.
 */
export async function publicChainTenders(requestId: string): Promise<ChainTenderLink[]> {
  if (!isUuid(requestId)) return [];
  return withTenant(null, null, async (q) => {
    const { rows } = await q.query<{
      request_id: string;
      chain_namespace: string;
      chain_id: number;
      registry: string;
      rfq_id: string;
      tender_id: string | null;
      tx_hash: string;
    }>(
      `SELECT request_id, chain_namespace, chain_id, registry, rfq_id, tender_id, tx_hash
         FROM app.public_chain_tender($1)`,
      [requestId],
    );
    return rows.map((r) => ({
      requestId: r.request_id,
      chainNamespace: r.chain_namespace,
      chainId: r.chain_id,
      registry: r.registry,
      // `numeric` and `bigint` both arrive as strings through pg, and both must become BigInt
      // rather than Number: a uint256 id above 2^53 silently collapses onto a neighbour as a double.
      rfqId: BigInt(r.rfq_id),
      tenderId: r.tender_id === null ? null : BigInt(r.tender_id),
      txHash: r.tx_hash,
    }));
  });
}

/**
 * The scoring rubric a publicly-advertised tender commits to, for a reader with no account.
 *
 * NULL MEANS THE STANDARD WEIGHTS AND NOT "NOTHING", and the caller is what turns that into a
 * served document. A tender with no rubric of its own committed `hashScoringRubric(STANDARD_RUBRIC)`
 * — so the honest public answer is those weights, not silence. The same null also covers a tender
 * that is invite-only, unpublished or non-existent, which is 0026's rule: a caller holding a uuid
 * must not be able to tell them apart.
 *
 * WHY IT IS PUBLIC AT ALL. A bidder deciding whether to spend a deposit is entitled to know what
 * their bid will be scored against, and the evaluator must fetch the criteria to hash them against
 * the value in contract storage. The hash is already on a public chain; publishing the preimage is
 * what makes that hash mean anything.
 */
export async function publicTenderRubric(requestId: string): Promise<unknown | null> {
  if (!isUuid(requestId)) return null;
  return withTenant(null, null, async (q) => {
    const { rows } = await q.query<{ rubric: unknown | null }>(
      "SELECT app.public_tender_rubric($1) AS rubric",
      [requestId],
    );
    return rows[0]?.rubric ?? null;
  });
}

/**
 * Every published version of the pack, oldest first, for a reader with no account.
 *
 * This is the list `matchManifest` takes, so it is the same statement the signed-in reader uses: a
 * supplier presenting a root must be told "current", "stale" or "unknown" by the public page and by
 * the authenticated one alike, or the words mean nothing.
 *
 * NOTICE-LEVEL AND NOT PACK-LEVEL, which is why 0031 leaves this one open. The root "is already on
 * chain as `metadataHash`", published unretractably by the publish flow, and the closing date is the
 * one fact a supplier cannot decide whether to register without. A version row is an ordinal, a
 * root, a deadline and a publication instant: no document, no filename, no `content_sha256`.
 */
export async function publicPackVersions(requestId: string): Promise<PackVersion[]> {
  if (!isUuid(requestId)) return [];
  return withTenant(null, null, (q) => selectVersions(q, requestId));
}

/**
 * The numbered instruments that changed this tender, for a reader with no account.
 *
 * Publication to the pack page is the primary notification the spec names — "Publication to the
 * pack page is the primary notification and direct notice the secondary" — so the public page is
 * where an addendum is *served*, not merely recorded. A page that cannot list the instruments
 * cannot discharge the primary notification, which is why this is required rather than nice to
 * have.
 *
 * AND IT IS THE REASON 0031 IS ASYMMETRIC. The design's access model gives this row of its table two
 * words of its own: "**Staleness visibility.** A supplier assessing the notice must be able to see
 * the requirement has moved, even behind a gated pack." The summary is the only field in this schema
 * that says what moved, and it is the only one a notice can carry without opening the documents.
 *
 * The issuer is not a field: see `addendaFor`, and 0026's revoke, which this file still depends on.
 */
export async function publicAddenda(requestId: string): Promise<Addendum[]> {
  if (!isUuid(requestId)) return [];
  return withTenant(null, null, (q) => selectAddenda(q, requestId));
}
