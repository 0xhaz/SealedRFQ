import { withTenant } from "./index.js";
import { type RegisterEntry, selectRegister } from "./packClarifications.js";
import {
  type Addendum,
  type EffectivePackDocument,
  PackError,
  type PackVersion,
  effectiveDocumentsOf,
  readVerifiedBytes,
  selectAddenda,
  selectVersions,
} from "./packs.js";
import type { RequestStatus, RequestType } from "./requests.js";

/**
 * Every read in this system that happens without an account. All of them, and only these.
 *
 * The spec's *Access and notification* section is the whole brief for this file: "Who may read a
 * published pack document is decided by who may see the tender, not by holding its hash. Under the
 * `private` policy that is the owning organisation and the invited suppliers. An open tender widens
 * the audience without the store changing, and a regime that forbids a registration wall widens it
 * to anyone — which is why the store does not assume an account exists. **Anonymous download
 * therefore only arises for a tender whose audience is wider than its invitee list.**"
 *
 * So: a tender that is **published** and **not invite-only** is readable by anybody, and nothing
 * else is. Both halves of that live in `app.pack_is_public`, which 0026's public policies call and
 * which this file does not restate — see "one layer, deliberately" below.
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
 * rows it returns are the rows 0026's public terms admit.
 *
 * ONE LAYER, DELIBERATELY. Not one of these functions repeats its entitlement in a WHERE clause:
 * no `invite_only = false`, no `EXISTS (pack_versions)`, no `published_at IS NOT NULL`. That is this
 * package's convention and `effectivePackDocuments` states it — "entitlement is the policy's job …
 * a query that second-guesses it in either direction either hides the pack from the supplier who
 * was invited to bid or shows it to an organisation that was not" — but there is a second reason
 * that matters more here. A copy of the rule in this file would make the test that proves the rule
 * pass with the rule deleted from the database. The proof of an undisclosed answer never reaching
 * a stranger is a test that deletes `published_at IS NOT NULL` from 0026's policy and watches the
 * answer text come back; with a filter here as well, that deletion would change nothing observable
 * and the test would be proving its own second layer. Defence in depth is worth having where the
 * layers can be tested apart. Two copies of one rule, in one package, exercised by one test, are
 * not depth — they are a way to not notice that the rule is gone.
 *
 * WHAT A STRANGER MAY SEE, which is the column lists below and nothing wider. 0026 adds no grant,
 * so the answer is the column lists 0021, 0023 and 0024 already wrote; `clarifications.asked_by_org`
 * is held by nobody in this role, and `addenda.issued_by` is withdrawn from it by 0026. The two
 * definer functions 0026 adds are the only place a column list is narrowed *for* the public rather
 * than for everybody, and that is `requests`, whose SELECT is still granted table-wide from 0002.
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
 * The one refusal this module has, written once so the five states behind it cannot drift into four
 * sentences a stranger could tell apart.
 */
const NO_SUCH_DOCUMENT = "no such pack document";

/** The facts of a tender a stranger may see. Not a `RequestRow`: four of its fields are withheld. */
export type PublicTender = {
  id: string;
  title: string;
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
 * form that can name four columns and widen nothing else.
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
      "SELECT id, title, type, status FROM app.public_tender($1)",
      [requestId],
    );
    return rows[0] ?? null;
  });
}

/**
 * The documents a bid would be priced against, for a reader with no account.
 *
 * The same statement as `effectivePackDocuments`, through `effectiveDocumentsOf`, because
 * publication hashes this set: two queries that could drift would leave the manifest root
 * committing to a set that is not the one the public page shows, and nothing anywhere would report
 * it. The only difference between the two readers is the session their transaction is opened with.
 *
 * Superseded documents are absent here and still *downloadable* by id, which is the property the
 * whole binding rests on — "which version did this bid answer?" is answerable only while the old
 * bytes are still there.
 */
export async function publicPackDocuments(requestId: string): Promise<EffectivePackDocument[]> {
  if (!isUuid(requestId)) return [];
  return withTenant(null, null, (q) => effectiveDocumentsOf(q, requestId));
}

/**
 * Every published version of the pack, oldest first, for a reader with no account.
 *
 * This is the list `matchManifest` takes, so it is the same statement the signed-in reader uses: a
 * supplier presenting a root must be told "current", "stale" or "unknown" by the public page and by
 * the authenticated one alike, or the words mean nothing.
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
 * have. The issuer is not a field: see `addendaFor`, and 0026.
 */
export async function publicAddenda(requestId: string): Promise<Addendum[]> {
  if (!isUuid(requestId)) return [];
  return withTenant(null, null, (q) => selectAddenda(q, requestId));
}

/**
 * The disclosed clarification register, for a reader with no account.
 *
 * Disclosed only, and that is `clarifications_public_pack`'s `published_at IS NOT NULL` doing it
 * rather than anything here. An undisclosed answer is the buyer's private working reply to one
 * bidder, which is the unequal advantage the three-state register exists to prevent; serving one to
 * the world is the worst form of the failure 0024 was written against, because it is unequal
 * disclosure to everybody at once except the bidders who are relying on the register.
 *
 * The asker is not a field and nothing derivable from the asker is returned — not even `asked_at`.
 * `selectRegister` holds that list for both readers so there is one place to not widen.
 */
export async function publicClarifications(requestId: string): Promise<RegisterEntry[]> {
  if (!isUuid(requestId)) return [];
  return withTenant(null, null, (q) => selectRegister(q, requestId));
}

/**
 * The bytes of one pack document of one tender, for a reader with no account.
 *
 * TWO IDS, AND BOTH IN THE WHERE CLAUSE — the one place this file does put a term in a query, and
 * it is not an entitlement term. `packDocumentBytes` takes a document id alone and leans on the
 * row's policy, which is right for a signed-in reader and wrong here, because the public download
 * route serves `/tender/<request>/download/<document>` and then calls `recordDownload(request,
 * document)`. A document of tender A fetched under tender B's url would either be logged against
 * B — a false statement, in B's buyer's own permanent downloader list, about a file B never
 * published — or be refused by `pack_downloads_document_same_request` *after* the bytes had already
 * been served, leaving a download outside the notification scope an addendum must reach. So the
 * pair is checked here, against `pack_documents_id_request`, and a mismatch is the same refusal as
 * a document that does not exist.
 *
 * `mediaType` is returned because the route must send the type that was *published* and must never
 * sniff one: `addPackDocument` records it at upload for exactly this reason, and an unrecognised
 * extension is already stored as `application/octet-stream`. The org-scoped sibling does not return
 * it, because no signed-in caller needed it yet.
 *
 * One sentence for every refusal, for `publicTender`'s reason: a malformed id, an unknown id, a
 * document of another tender, a draft pack and an invite-only tender are one answer, and the route
 * above it turns all of them into one 404.
 */
export async function publicPackDocumentBytes(
  requestId: string,
  documentId: string,
): Promise<{ filename: string; mediaType: string; bytes: Buffer }> {
  if (!isUuid(requestId) || !isUuid(documentId)) throw new PackError(NO_SUCH_DOCUMENT);
  const row = await withTenant(null, null, async (q) => {
    const { rows } = await q.query<{
      filename: string;
      media_type: string;
      content_sha256: string;
    }>(
      `SELECT filename, media_type, content_sha256
         FROM pack_documents
        WHERE id = $1 AND request_id = $2`,
      [documentId, requestId],
    );
    return rows[0] ?? null;
  });
  if (!row) throw new PackError(NO_SUCH_DOCUMENT);
  return {
    filename: row.filename,
    mediaType: row.media_type,
    bytes: await readVerifiedBytes(row.content_sha256),
  };
}
