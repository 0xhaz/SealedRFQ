import type { PoolClient } from "pg";
import { withTenant } from "./index.js";
import { PackError } from "./packs.js";

/**
 * The two records that make an addendum reachable: what each bidder has acknowledged, and who took
 * the documents.
 *
 * 0023 gave the pack the one instrument that may change it, and an instrument nobody can be shown
 * to have received is not an instrument. So two facts are recorded beside it.
 *
 * **Acknowledgement is per version.** "I have read the tender" is not a thing a bidder can be held
 * to once the tender has changed; "I have read ordinal 2" is. Every regime surveyed turns on that
 * distinction, and so does the only interesting question at opening: a bid whose manifest root
 * matches a superseded version was priced against an older pack, and whether that is a problem
 * depends on whether the bidder had acknowledged the newer one. The record here is what makes that
 * answerable, and the refusal of an acknowledgement for a version that does not exist is a
 * composite foreign key rather than a check in this file — `(request_id, ordinal)` is the natural
 * key of `pack_versions`, so the constraint holds for any statement and not only for this one.
 *
 * **THE DOWNLOAD LOG WAS THE NOTIFICATION SCOPE AND IS NOT ANY MORE — 0031 MOVED IT, AND THIS
 * PARAGRAPH IS THE CORRECTION.** It read: "**The download log is the notification scope.** When an
 * addendum issues, it must reach everyone who took the documents — not everyone who was invited.
 * Under an open tender those are different sets and the second does not contain the first." That was
 * true of the system it was written for, where a supplier could hold the documents anonymously and
 * appear nowhere on the invitee list. 0031 served the documents only to a registered company, so the
 * second set now *contains* the first by construction — the design's own reasoning, in its own
 * words: "Everyone holding documents is a registered organisation with a `contact_email`, so there
 * is no unreachable participant to design around."
 *
 * So the scope is `request_invitations` — the table registration writes to and
 * `app.invited_to_request` tests — and the log is **evidence of which file a bidder took and when**,
 * which is narrower and still worth having. The nullable `org_id` and the `anon_token` are what that
 * older model needed; they are still in the schema and nothing writes a token any more.
 * `downloadersFor` returns an addressed set rather than a count because that is still the useful
 * shape, but the buyer's addendum control reads the *participant* count for its scope and this list
 * only for how many of those have actually fetched something. It was reading the length of this list
 * as the scope, which is how a buyer came to be told "there is no direct notice owed" on a tender
 * with registered participants; the module said so first and the surface believed it.
 *
 * `recordDownload` is the one write in this package with no acting user. It was written that way
 * because the public pack route served somebody who may have had no account — which 0031 ended: the
 * route resolves a session, the read is entitled through `pack_documents_owner_or_invited`, and the
 * row always names an organisation. The signature keeps its shape because the *table* still admits
 * both forms and because its INSERT policy still cannot authenticate its author; what changed is
 * that no caller exercises the tokenless form. 0025's INSERT policy carries the consequences and
 * the alternatives that were rejected; the short version is that `org_id` on a download row is this
 * application's claim and not the database's finding, and the mitigation is that nothing on that
 * table can be read, altered or removed through this role — only added, and only against a pack
 * that has actually been published.
 *
 * Which is also the cost, because it is the same missing policy read the other way round: a forged
 * downloader is **permanent**. Nobody can take it out through this role — not the buyer whose
 * tender it is — so a rival padded into this list appears, in the buyer's own view and for good, to
 * hold documents it never took. That was once a forgery inside the record of who an addendum had to
 * reach, which is what made it serious; it is now a forgery inside the record of what a bidder was
 * shown, which is less and is not nothing. It is also much harder to reach: a row needs a session
 * whose organisation the pack policy admits, so the forger has to be a participant already and can
 * only forge itself. The answer is still rate limiting the route rather than an UPDATE path here.
 *
 * Two things in this file exist to keep that log honest in the other direction, both added by 0027
 * and both documented where they are: `token_presented`, so a buyer could tell an addressee that
 * came back from one that fetched once, with **every** download still logged; and
 * `relatedToRequest`, which is why a signed-in visitor with no part in the tender was logged as a
 * token rather than as its organisation. Both belong to the anonymous model and neither has a
 * caller since 0031 — `token_presented` is null on every row this route can now write, and
 * `relatedToRequest` was removed from the route because the read's own policy asks the two terms it
 * asked. They are described in the past tense on purpose; retiring them is a separate decision from
 * the behaviour change and is not taken here.
 */

/** A uuid, so a malformed id asks about something that cannot exist rather than raising a cast error. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The shape 0025's CHECK admits, asserted here so a refusal is a sentence rather than a constraint
 * name — and so the route's author meets the rule at the call site as well as in the migration.
 *
 * WHAT A TOKEN MUST NOT BE: not an IP address, not a user agent, not a hash of either, and not a
 * hash of anything else that identifies the person or the machine. The buyer reads this value. A
 * token derived from an address turns the download log into a record of where each anonymous
 * supplier sat, and hashing does not fix it — the whole IPv4 space is enumerable in seconds, so a
 * hash of an address *is* the address. It is a random value the route mints and keeps in a cookie,
 * and its only job is to be the same token on that visitor's next request. The pattern below cannot
 * tell a random token from a hash, which is why this paragraph exists.
 */
const ANON_TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

/** The `integer` column's ceiling, so a larger number is a refusal and not a 22003 from the driver. */
const MAX_ORDINAL = 2 ** 31 - 1;

/**
 * One downloader, as the buyer must address them. Exactly one of the first two is set.
 *
 * `tokenReturned` is the distinction 0027 adds, and it is per *addressee* rather than per fetch:
 * true when any of this token's downloads presented a token it already held, false when every one
 * of them minted a fresh one, and null when there is no token to present — a signed-in
 * organisation, which has identified itself and so needs no proxy for "came back", or a row written
 * before the column existed.
 *
 * WHAT IT IS FOR, and what it is not. A buyer looking at this list cannot tell a supplier that is
 * pricing the work from a link preview, a scanner or a crawler, and `pack_downloads` has no prune
 * path through this role, so the list only grows. A token that came back is a visitor that kept a
 * cookie for a year and fetched again; a token that never did is one fetch by something that may
 * not have been a person. It is a weak signal and that is deliberate — it must not become a strong
 * one, because the strong versions are all fingerprints and 0025 refuses those by name. It is not a
 * licence to drop anybody from the notification scope: `false` is also what a genuine supplier's
 * first and only download looks like, and an addendum that does not reach a bidder is the failure
 * every regime surveyed treats as fatal to the procurement.
 */
export type Downloader = {
  orgId: string | null;
  anonToken: string | null;
  tokenReturned: boolean | null;
};

/**
 * A bidder records that it has seen one version of the pack.
 *
 * Idempotent: the primary key is `(request_id, org_id, ordinal)` and the insert conflicts onto
 * nothing, because clicking twice is not two acknowledgements and must not be an error either.
 *
 * The version is named by its ordinal, which is what the bidder is shown. A version that does not
 * exist is refused by `pack_acknowledgements_version_exists` — deliberately a constraint and not a
 * lookup here, because a lookup that finds nothing inserts nothing and raises nothing, so the rule
 * would hold only for callers who remembered to count the rows.
 *
 * No row lock, unlike `addPackDocument`, `publishPack` and `issueAddendum`. Those three read a
 * precondition in one table and write to another, and READ COMMITTED lets two of them each see the
 * other's precondition before either commits — `lockPack` exists for exactly that. There is no
 * read here that the write depends on: the invitation test below only chooses the wording of a
 * refusal the policy would raise anyway, and the version's existence is checked by a referential
 * constraint, which takes a KEY SHARE lock on the `pack_versions` row it matched, so a concurrent
 * transaction cannot delete the version out from under this acknowledgement.
 */
export async function acknowledgePack(
  userId: string,
  orgId: string,
  input: { requestId: string; ordinal: number },
): Promise<void> {
  // `input?.` and a guard on each field: this is called from untyped JavaScript, where an absent
  // field would otherwise reach the driver as a null and come back as a constraint name, or throw
  // before the transaction opens, outside `withTenant`, where no mapping downstream recognises it.
  if (typeof input?.requestId !== "string" || !UUID.test(input.requestId)) {
    throw new PackError("that is not a request id");
  }
  const ordinal = assertOrdinal(input.ordinal);

  await withTenant(userId, orgId, async (q) => {
    try {
      // The same term the INSERT policy evaluates, so the check and the policy cannot disagree
      // about who may acknowledge. Without it an uninvited caller gets a `42501`, which says
      // nothing it could show a user; "no such tender, or you were not invited" is one sentence for
      // the two states on purpose, because an uninvited organisation must not be able to tell a
      // tender it cannot see from a tender that does not exist.
      if (!(await invited(q, input.requestId))) {
        throw new PackError("no such tender, or you were not invited to bid for it");
      }
      await q.query(
        `INSERT INTO pack_acknowledgements (request_id, org_id, ordinal)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [input.requestId, orgId, ordinal],
      );
    } catch (e) {
      if (e instanceof PackError) throw e;
      throw asAcknowledgementError(e);
    }
  });
}

/**
 * The highest version this organisation has acknowledged on this tender, or null.
 *
 * Highest and not latest, because acknowledging an older version afterwards does not unsay the
 * newer one — a bidder that has seen ordinal 2 has seen the change, whatever order it clicked in.
 *
 * `org_id = $2` is in the WHERE clause, which is a departure from `effectivePackDocuments` and
 * worth naming so it is not read as the mistake that module warns against. There the org term would
 * have been *entitlement*, which belongs to the policy and nowhere else. Here it is the subject of
 * the question: this function asks what the acting organisation has acknowledged, and the policy
 * still decides whether that row may be read at all.
 *
 * What is therefore missing, and where it belongs: the buyer cannot ask this what a *bidder* has
 * acknowledged, because the acting organisation is the only subject the signature admits. The
 * SELECT policy already admits the buyer to every acknowledgement on its own tender, so the reader
 * that answers "may this bid be accepted against this version?" is a function away and needs no
 * migration — and it belongs with bid acceptance, in sub-project 2, where that gate is built.
 */
export async function acknowledgedOrdinal(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<number | null> {
  // A read, so a malformed or unreadable tender is "nothing acknowledged" rather than a refusal:
  // the caller cannot tell "no such tender" from "not acknowledged yet", which is the answer an
  // organisation with no part in the tender should get.
  if (typeof requestId !== "string" || !UUID.test(requestId)) return null;

  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<{ ordinal: number | null }>(
      `SELECT max(ordinal) AS ordinal
         FROM pack_acknowledgements
        WHERE request_id = $1 AND org_id = $2`,
      [requestId, orgId],
    );
    return rows[0]?.ordinal ?? null;
  });
}

/**
 * Record that somebody took one file of a published pack.
 *
 * No acting user, and that is now a property of the *table* rather than of the caller.
 *
 * THE SPEC PARAGRAPH THIS USED TO CITE IS SUPERSEDED, AND IT WAS CITED AS LIVE AUTHORITY. It read:
 * "this is called by the public pack route, which serves a supplier who may have no account — the
 * spec is explicit that a regime forbidding a registration wall widens the audience to anyone, and
 * that identifying yourself is optional and buys direct notice of addenda." The supplier
 * participation design replaces that in as many words: "the documents themselves, and the
 * clarification register, require a registered company", and it names "the anonymous-download model
 * that is currently built" as the thing it supersedes. Identifying yourself is no longer optional
 * and no longer buys notice; it is the gate, and notice follows from the participant row rather than
 * from a download.
 *
 * So the caller is the download route, which resolves a session and is refused bytes without one.
 * The row carries either the organisation the route knows from a session, or an opaque token from a
 * cookie, and never both — and nothing writes a token any more. The signature keeps both forms
 * because 0025's CHECK admits both and this function is not the place to narrow a column; what is
 * gone is the caller that needed the second.
 *
 * Because there is no user there is no `app.active_org()`, so this is the first write in the schema
 * whose INSERT policy cannot authenticate its author. 0025 states what that permits in full. The
 * three refusals that remain are real and each is a single rule:
 *
 * - the pack must be published, which is the policy's only term, and which is what stops a stranger
 *   who has guessed a document id from writing into the private download log of a draft tender;
 * - the document must belong to the named tender, which is the composite foreign key;
 * - exactly one downloader must be named, which is a CHECK and is also guarded below.
 *
 * The refusals are read from the SQLSTATE rather than from a read before the write. A pre-check
 * would need the same definer function the policy calls, so it would add a round trip to a route
 * that runs on every download and a second layer in front of a rule that is already enforced where
 * it has to be.
 *
 * May this be called for an unpublished pack? **No**, by the policy, and the cost is smaller than
 * it was: an invited supplier who reads a draft document before publication is not logged, so the
 * log does not record that they saw it. It is no longer a gap in the *notification* scope — that is
 * the participant row, which exists whether anything was downloaded or not — but it is still a gap
 * in the evidence of what was shown. Logging a draft download instead would let a caller put rows
 * into the download log of a tender nobody has published, which is a fabrication about a private
 * draft and a worse trade.
 *
 * And a download against a tender that does not exist? **Refused**, with the same sentence as a
 * tender whose pack is not published, because the caller may be a stranger and must not learn which
 * of the two it hit. The route serving the file will fail to find it in any case; recording the
 * download of a document that does not exist would put an addressee into the notification scope of
 * a tender that cannot issue an addendum, which is a bug that would never surface.
 */
export async function recordDownload(input: {
  requestId: string;
  packDocumentId: string;
  orgId?: string;
  anonToken?: string;
  /**
   * Whether `anonToken` arrived in a cookie rather than being minted on this request. Required with
   * a token and refused without one — see `Downloader.tokenReturned` and 0027.
   *
   * A boolean and not an optional convenience: the caller is the only layer that knows, so a
   * missing value cannot be inferred later and a default would be a claim. `tokenPresented: false`
   * on every call would be a route that had stopped looking at the cookie jar, which is a bug this
   * signature can at least make visible at the call site.
   */
  tokenPresented?: boolean;
}): Promise<void> {
  if (typeof input?.requestId !== "string" || !UUID.test(input.requestId)) {
    throw new PackError("that is not a request id");
  }
  if (typeof input.packDocumentId !== "string" || !UUID.test(input.packDocumentId)) {
    throw new PackError("that is not a pack document id");
  }
  // `null` and `undefined` both mean "not given", because one of these arrives from a session that
  // may be absent and the other from a cookie that may not be set, and a caller in untyped
  // JavaScript will use whichever it has.
  const orgId = input.orgId ?? null;
  const anonToken = input.anonToken ?? null;
  if ((orgId === null) === (anonToken === null)) {
    throw new PackError(
      "a download is recorded against either an organisation or a token, not both",
    );
  }
  if (orgId !== null && (typeof orgId !== "string" || !UUID.test(orgId))) {
    throw new PackError("that is not an organisation id");
  }
  if (anonToken !== null && (typeof anonToken !== "string" || !ANON_TOKEN.test(anonToken))) {
    throw new PackError("that is not an opaque download token");
  }
  /*
   * The provenance flag belongs to the token and to nothing else, which is `pack_downloads_token_provenance`
   * read in both directions. Guarded here rather than left to the CHECK for the reason every other
   * guard in this file exists: a 23514 is a constraint name, and this one would arrive on a route
   * serving a stranger who can do nothing about it. `undefined` and `null` are both "not given",
   * as above, because one of these arrives from a route holding a cookie jar and the other from a
   * caller that has none.
   */
  const tokenPresented = input.tokenPresented ?? null;
  if (anonToken === null && tokenPresented !== null) {
    throw new PackError(
      "a download attributed to an organisation has no token, so nothing can be said about one",
    );
  }
  if (anonToken !== null && typeof tokenPresented !== "boolean") {
    throw new PackError(
      "a download attributed to a token must say whether that token was presented or minted",
    );
  }

  /*
   * `withTenant(null, null)`, which is a transaction in which every policy that consults the
   * session evaluates to false — the correct state for a request with no account behind it, and
   * what `index.ts` means by having no "as nobody" shortcut. The organisation, when there is one,
   * travels as a column value and not as a session: it is a thing the row says, not a thing this
   * transaction is entitled to.
   *
   * One statement, so no lock. There is nothing read here for the write to depend on, and the two
   * constraints that decide it are evaluated against the row being written.
   */
  await withTenant(null, null, async (q) => {
    try {
      await q.query(
        `INSERT INTO pack_downloads
           (request_id, pack_document_id, org_id, anon_token, token_presented)
         VALUES ($1, $2, $3, $4, $5)`,
        [input.requestId, input.packDocumentId, orgId, anonToken, tokenPresented],
      );
    } catch (e) {
      throw asDownloadError(e);
    }
  });
}

/**
 * Who took this tender's documents, deduplicated.
 *
 * It said "the set an addendum must reach", and since 0031 that set is the participant list rather
 * than this one. Every company that can take a document is already a `request_invitations` row, so
 * this is a subset of the scope and not the scope — the buyer's addendum control reads
 * `invited_count` for who must be told and this list for how many of them have actually fetched
 * something. It is still the only answer to "what was this bidder shown, and when".
 *
 * Deduplicated in the reading and not in the writing. The table keeps every fetch, because "when
 * did they take it?" is a different question and the log is the only place it can be answered; this
 * is a list of companies, so a supplier who took three files appears once.
 *
 * The buyer and nobody else, by the SELECT policy. A bidder gets an empty list — not even its own
 * row, because a policy decides rows and "my download" and "a rival's download" are the same shape
 * of row. Which rivals are pricing a sealed tender is the single most valuable thing a competitor
 * could be told.
 *
 * A KNOWN LIMITATION, which is accepted and documented rather than fixed, and which a reader of
 * this module will meet here:
 *
 * This list and the clarification register together form a channel that neither creates alone. The
 * register withholds *who asked* a question — that is the whole point of 0024, down to the missing
 * column grant. But on a tender where exactly one organisation downloaded the pack and exactly one
 * question was asked, the buyer can name the asker by elimination. More generally, a small
 * downloader set narrows the asker to that set.
 *
 * It is not fixable from either side. Removing or coarsening this list would destroy the record of
 * what each bidder was shown, which is the thing the table exists for now that the notification
 * scope has moved; withholding the question count would make the register useless. And the
 * elimination channel does not close with the move — the participant list is at least as small and
 * is also the buyer's to read. The asker's anonymity was always a property
 * that degrades as the candidate set shrinks — with two bidders it is weak however it is stored —
 * and no schema can hold it on a tender with one participant. So it is written down here, and the
 * mitigation if it ever matters is procedural rather than technical: a tender with one downloader
 * has no competition to protect.
 *
 * **Do not narrow this list to address it.** A buyer that cannot see what each bidder was shown
 * cannot argue afterwards that a bid was priced against the pack it cites, and a buyer that cannot
 * see which participants have the documents is reading its own notification duty blind.
 */
export async function downloadersFor(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<Downloader[]> {
  if (typeof requestId !== "string" || !UUID.test(requestId)) return [];

  const rows = await withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<{
      org_id: string | null;
      anon_token: string | null;
      token_returned: boolean | null;
    }>(
      /*
       * `GROUP BY` rather than `SELECT DISTINCT`, because the list now carries one aggregate.
       * `bool_or` is the whole of "did this addressee come back": true if any of its fetches
       * presented a token it already held, false if every one minted a fresh one, and null when
       * every row is null — an organisation, which has no token, or a row written before 0027. The
       * grouping is over the same two columns the DISTINCT was over, so the set of addressees is
       * unchanged; only the third value is new.
       *
       * Organisations first and then tokens, each in a stable order, so a buyer's list does not
       * reshuffle between two reads of the same unchanged log.
       */
      `SELECT org_id, anon_token, bool_or(token_presented) AS token_returned
         FROM pack_downloads
        WHERE request_id = $1
        GROUP BY org_id, anon_token
        ORDER BY org_id NULLS LAST, anon_token`,
      [requestId],
    );
    return rows;
  });

  return rows.map((r) => ({
    orgId: r.org_id,
    anonToken: r.anon_token,
    tokenReturned: r.token_returned,
  }));
}

/**
 * Has this organisation any part in this tender — as its buyer, or as an organisation invited to
 * bid for it?
 *
 * ONE CALLER, AND IT IS NOT AN ENTITLEMENT TEST. The public download route asks this to decide
 * *how to attribute* a download, and nothing else: whether the row it writes names the visitor's
 * organisation or an opaque token. It cannot refuse a download, it cannot admit one, and the bytes
 * are served either way — entitlement for a public pack document lives in `app.pack_is_public` and
 * in the policies that call it, and `publicPack.ts` sets out at length why that rule is not
 * restated anywhere. This asks a different question, about a *record*, and the answer the route
 * takes from a false is the strictly less privileged one.
 *
 * WHY THE ROUTE NEEDS IT. `sessionTenant()` returns the active organisation of any signed-in
 * session, with no relation to the tender required, and the route used to write that organisation
 * into `pack_downloads` — a table with no UPDATE and no DELETE path through this role. So a rival
 * who merely *looked* at an openly advertised pack was permanently disclosed to the buyer, inside
 * the record that decides who an amendment must reach, while the page told them in bold that
 * nothing but an opaque token was kept. The spec is specific: "Identifying yourself is optional and
 * buys direct notice of addenda." For an organisation with no part in the tender it was neither
 * optional nor disclosed, so the organisation is no longer recorded for one.
 *
 * WHY THESE TWO TERMS AND NOT A WIDER OR NARROWER SET. They are the two the `private` policy names
 * as the pack's audience — "the owning organisation and the invited suppliers" — and they are the
 * two the rest of this schema already uses to mean "has a part in this tender":
 * `app.owns_request` and `app.invited_to_request`, both scoped to `app.active_org()` and both
 * already asked by the policies on every pack table. Asking them rather than restating them is
 * what keeps this from becoming a third definition of "a supplier on this tender" — there are
 * already two, and the final review is right that they do not overlap on an open tender. This
 * function does not settle that question; it declines to invent a third answer to it.
 *
 * WHAT IS LOST, said plainly: an invited supplier is still recorded as itself, because it is
 * already known to this tender and direct notice is what the record is for; and a signed-in
 * stranger is recorded as a token, so the buyer sees one more anonymous addressee instead of a
 * name. That stranger was never in the notification scope the invitation list defines, and an
 * addendum still reaches their token.
 */
export async function relatedToRequest(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<boolean> {
  // A malformed id is nobody's tender, and this is a question rather than a write: `false` is the
  // answer that attributes the download to a token, which is the safe direction.
  if (typeof requestId !== "string" || !UUID.test(requestId)) return false;

  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<{ related: boolean }>(
      "SELECT app.owns_request($1) OR app.invited_to_request($1) AS related",
      [requestId],
    );
    return rows[0]?.related === true;
  });
}

/** The policy's own term, asked as a question so a refusal can be a sentence instead of a 42501. */
async function invited(q: PoolClient, requestId: string): Promise<boolean> {
  const { rows } = await q.query<{ invited: boolean }>(
    "SELECT app.invited_to_request($1) AS invited",
    [requestId],
  );
  return rows[0]?.invited === true;
}

/**
 * `ordinal` is a number, so the ways it arrives wrong are not the ways a string does — which is why
 * this is a guard of its own rather than a `typeof` at the call site.
 *
 * `NaN` compares false against every bound, so `ordinal < 1` would let it through; a float passes
 * every comparison and then truncates silently in an `integer` column, so acknowledging version 1.9
 * would record version 1; `Infinity` and anything past 2^31 raise a `22003` from the driver, which
 * is a numeric-overflow code no caller should have to recognise. The parked finding this follows is
 * the same one `packClarifications.assertText` records: a value from untyped JavaScript must become
 * a refusal from the refusal path, not an exception thrown before the transaction opens.
 */
function assertOrdinal(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new PackError("a pack version is named by a whole number");
  }
  if (value < 1 || value > MAX_ORDINAL) {
    throw new PackError("there is no such version of a pack");
  }
  return value;
}

/**
 * Acknowledgement's error mapping.
 *
 * `PackError` is reused rather than a third parallel class invented, for the reason
 * `packClarifications.asClarificationError` gives: a caller discriminating "this is a pack-area
 * refusal I can show someone" should not have to learn another name for the same thing.
 */
function asAcknowledgementError(e: unknown): Error {
  const code = (e as { code?: string }).code;
  // 42501 insufficient_privilege: the INSERT policy refused the row — an organisation that is not
  // the active one, or a tender it was not invited to. The pre-check above answers the usual case
  // with a sentence, so this is the race and anything that reaches the statement another way.
  if (code === "42501")
    return new PackError("no such tender, or you were not invited to bid for it");
  // 23503 foreign_key_violation: the rule this table's shape exists to hold. The version named does
  // not exist on that tender — `pack_acknowledgements_version_exists` is the constraint, and this is
  // the only place its refusal becomes a sentence.
  if (code === "23503") {
    return new PackError(
      "that version of the pack does not exist, so there is nothing to acknowledge",
    );
  }
  /*
   * 23514 check_violation: `pack_acknowledgements_ordinal_check`, which no call of this function can
   * reach, and the arm is kept anyway.
   *
   * `assertOrdinal` refuses everything below 1 before the statement runs, and even past that guard
   * the composite foreign key stands in front of the CHECK for every such value: `pack_versions`
   * carries its own `ordinal >= 1` (0021), so no version exists at 0 or below for an acknowledgement
   * to reference, and the refusal would be a 23503 rather than this. The column CHECK is therefore
   * defence in depth behind two rules, reachable only by a statement written somewhere other than
   * here. This arm exists so that the day the guard and the column stop mirroring each other — a
   * looser guard, or a tighter column — the divergence is a sentence rather than a raw SQLSTATE.
   */
  if (code === "23514") return new PackError("there is no such version of a pack");
  return e as Error;
}

/**
 * The download log's error mapping, and the one place the policy's single term becomes a sentence.
 *
 * `42501` and a missing tender say the same thing deliberately: this function's caller may be a
 * stranger with no session at all, and a stranger must not learn from an error whether a request id
 * it holds is a tender whose pack is unpublished or no tender at all.
 */
function asDownloadError(e: unknown): Error {
  const code = (e as { code?: string }).code;
  // 42501: `pack_downloads_log_write` refused the row, which has exactly one term — the pack is not
  // published, or the tender does not exist.
  if (code === "42501") {
    return new PackError("that tender has no published pack, so there is nothing to download");
  }
  // 23503 foreign_key_violation: `pack_downloads_document_same_request` — the document does not
  // exist, or it belongs to another tender.
  if (code === "23503") return new PackError("no such pack document on that tender");
  /*
   * 23514 check_violation: `pack_downloads_one_downloader` or `pack_downloads_token_opaque`, neither
   * of which any call of this function can reach — the guards above hold the same two rules, and
   * `ANON_TOKEN` is the column's pattern character for character. Kept for the reason the
   * acknowledgement mapper keeps its own: an unreachable arm costs a line, and a guard that drifts
   * from its column should surface as a refusal rather than as a constraint name. Both constraints
   * are observed directly by raw-SQL tests, because no call through this function can observe them.
   */
  if (code === "23514") return new PackError("that download is not recordable as given");
  return e as Error;
}
