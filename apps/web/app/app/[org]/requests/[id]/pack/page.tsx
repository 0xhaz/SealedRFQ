import { requireOrgAdmin } from "@/lib/v2/tenant";
import { tenderRubric } from "@sealedrfq/db";
import { chainTendersForRequest } from "@sealedrfq/db/chainTenders";
import { downloadersFor } from "@sealedrfq/db/packAccess";
import { clarificationsFor } from "@sealedrfq/db/packClarifications";
import { addendaFor, effectivePackDocuments, packVersions } from "@sealedrfq/db/packs";
import { getRequest } from "@sealedrfq/db/workspace";
import {
  STANDARD_RUBRIC,
  checkPublishable,
  hashRubric,
  hashScoringRubric,
} from "@sealedrfq/shared";
import Link from "next/link";
import { notFound } from "next/navigation";
import { IssueAddendum } from "./AddendumControls";
import { ClarificationRegister } from "./ClarificationControls";
import { AddPackDocument, PublishPack, RubricWeights } from "./PackControls";

export const dynamic = "force-dynamic";

const short = (s: string) => `${s.slice(0, 10)}…${s.slice(-6)}`;
const instant = (d: Date) => new Date(d).toISOString().replace(".000Z", "Z");

/**
 * Where a buyer assembles a tender's document pack and publishes it.
 *
 * The pack is the thing the parties are actually agreeing to: a bid is non-compliant *with* it, a
 * clarification clarifies it and an addendum amends it. So this page has two states and they are
 * not variations of one layout — they are before and after the moment the pack becomes a
 * representation made to other organisations.
 *
 * **Before publication** the buyer adds documents and may replace one with a new version.
 * **After publication** this page offers no control that changes the pack, because
 * `addPackDocument` refuses a published pack: an addendum is the only instrument that may change
 * one, and that is enforced on the connection that writes rather than agreed as a convention. A
 * control that could only produce that refusal would be a button whose single outcome is an error
 * dialog, so the published state draws the versions and says what the next instrument is instead.
 * Issuing the addendum is the next surface, not this one.
 *
 * `requireOrgAdmin` here, and both actions check the Clerk session again and the database checks
 * after them. The gate on this page keeps a member from arriving at controls they may not use; it
 * is not what refuses a crafted POST, which is the distinction `test/tenant.test.ts` keeps.
 */
export default async function Page({
  params,
}: {
  params: Promise<{ org: string; id: string }>;
}) {
  const { org, id } = await params;
  const { userId, orgId, orgSegment } = await requireOrgAdmin(org);

  const request = await getRequest(userId, orgId, id);
  // Invisible and absent are the same answer, as on the request page itself: an id must not become
  // an oracle for tenders this organisation was never shown.
  if (!request) notFound();
  // An invited supplier's administrator can see the request and does not own it. Reading a
  // published pack is theirs; assembling one is the buyer's, and the write policy says so too.
  if (request.org_id !== orgId) notFound();

  /*
   * Five reads, all under the same policies. `clarificationsFor` returns undisclosed answers to the
   * buyer and only disclosed ones to anybody else — the row-level policy decides that, not this
   * page — and `downloadersFor` is the buyer's alone, so a bidder's administrator who reached this
   * page would see an empty list rather than which rivals are pricing the work.
   *
   * `addendaFor` is the fifth and the newest. `packVersions` carries the ordinals, the roots, the
   * deadlines and the publication times and **not the summary**, so a history drawn from the version
   * list can say that the pack changed three times and never what changed — which is the one thing
   * an addendum exists to say. The issuer is not in the result and could not be: migration 0026
   * withdraws `SELECT (issued_by)` on that table from this role, so naming the column here would
   * fail closed with a `42501`. The same rows reach the public page through `publicAddenda`.
   */
  const [documents, versions, register, downloaders, addenda, chainLinks, rubric] =
    await Promise.all([
      effectivePackDocuments(userId, orgId, id),
      packVersions(userId, orgId, id),
      clarificationsFor(userId, orgId, id),
      downloadersFor(userId, orgId, id),
      addendaFor(userId, orgId, id),
      /*
       * The sixth read, and it is here to keep a refusal from being a surprise. `issueAddendum`
       * refuses a deadline move once a `chain_tenders` row exists, because the registry fixes
       * `bidDeadline` at creation and an extension the contract will not honour is a false statement
       * to every supplier. The data layer is the authority — hiding a control is not enforcement —
       * and the form uses this to say so before the buyer types a date it cannot have.
       */
      chainTendersForRequest(userId, orgId, id),
      /*
       * The seventh, and the reason the rubric line below can state a fact rather than a default.
       * Null is "this tender carries no rubric of its own", which is what every tender published
       * before 0045 committed to and what this one will commit to unless the buyer says otherwise.
       */
      tenderRubric(userId, orgId, id),
    ]);

  /*
   * A row in `pack_versions` exists only because somebody published, so "has a version" *is* "is
   * published" — the same discriminator the data layer and migration 0022 both use. No flag here
   * to fall out of step with it.
   */
  const latest = versions.reduce<(typeof versions)[number] | null>(
    (best, v) => (best === null || v.ordinal > best.ordinal ? v : best),
    null,
  );
  const published = latest !== null;
  /*
   * THE HASH THIS PACK WILL COMMIT, resolved the way publication resolves it rather than assumed.
   * It used to be `hashScoringRubric(STANDARD_RUBRIC)` unconditionally, which was true of every
   * tender and is no longer true of one that carries its own weights — and a page that showed the
   * standard hash beside a custom rubric would be showing a value the pack is not going to commit.
   *
   * A rubric that cannot be published shows as null rather than throwing the page: the publish
   * control refuses it with the reason, which is a better place to meet that than a crashed pack
   * page.
   */
  const weights = weightsOf(rubric);
  const rubricHash = (() => {
    try {
      return rubric === null
        ? hashScoringRubric(STANDARD_RUBRIC)
        : hashRubric(checkPublishable(rubric));
    } catch {
      return null;
    }
  })();

  return (
    <>
      <section className="desk-head">
        <h2 className="section-title">Document pack — {request.title}</h2>
        <p className="desk-head-sub">
          {request.type} · {request.status} ·{" "}
          {published ? `published as version ${latest.ordinal}` : "not published"} ·{" "}
          <Link className="linklike" href={`/app/${orgSegment}/requests/${request.id}`}>
            back to the request
          </Link>
        </p>
      </section>

      <div className="grid">
        <div className="col">
          <div className="panel">
            <div className="head">
              The documents
              <span className="hint">
                {published ? "fixed at publication" : "draft — nobody has been shown these"}
              </span>
            </div>
            {documents.length === 0 ? (
              <div className="note">
                This pack has no documents yet. A pack with no documents cannot be published: its
                root would be a commitment to nothing, which a later addendum could quietly fill in.
              </div>
            ) : (
              <table className="ledger">
                <thead>
                  <tr>
                    <th>File</th>
                    <th>Kind</th>
                    <th>Content hash</th>
                  </tr>
                </thead>
                <tbody>
                  {documents.map((d) => (
                    <tr key={d.id}>
                      <td>
                        <b>{d.filename}</b>
                      </td>
                      <td>{d.kind}</td>
                      <td className="mono-sm" title={d.contentSha256}>
                        {short(d.contentSha256)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {documents.length > 0 && (
              <div className="note">
                These are the versions nothing supersedes — the set a bid would be priced against.
                An earlier version of a replaced file is not listed here and is still served, which
                is what makes "which version did this bid answer?" answerable.
              </div>
            )}
          </div>

          {published ? (
            <div className="panel">
              <div className="head">
                Issue an addendum<span className="hint">one instrument only</span>
              </div>
              <div className="note">
                {weights === null
                  ? "Bids on this tender are scored against the standard weights — price 50, delivery 30, quality 20 — whose hash is committed in each version below. "
                  : `Bids on this tender are scored against its own weights — price ${weights.price}, delivery ${weights.delivery}, track record ${weights.quality} — whose hash is committed in each version below. `}
                <b>This pack is published, so an addendum is the only thing that changes it.</b> It
                carries the documents, may move the deadline, says in prose what changed, and mints
                the version whose root covers the result — one numbered record, so that "I priced
                the pack as amended by addenda 1 to 3" has a referent. The write path enforces that
                rather than trusting anyone to follow it.
              </div>
              <IssueAddendum
                requestId={request.id}
                ordinal={latest.ordinal}
                deadlineAt={instant(latest.deadlineAt)}
                /*
                 * THE NOTIFICATION SCOPE IS THE PARTICIPANT LIST AND NOT THE DOWNLOAD LOG, AND THIS
                 * LINE USED TO BE THE OTHER WAY ROUND.
                 *
                 * It was `downloaders.length` — a count of `pack_downloads` rows — which was the
                 * right set before 0031 and is the wrong one after it. Under the anonymous-download
                 * model a supplier could hold the documents while appearing nowhere on the invitee
                 * list, so the log was the only record of who an addendum had to reach. 0031 made
                 * every reader of a document a registered organisation, and the design says the
                 * problem "dissolves rather than moves" because "everyone holding documents is a
                 * registered organisation with a `contact_email`". The route's own docstring says
                 * the log "stops being the notification scope … and becomes evidence of *which
                 * file* a bidder took".
                 *
                 * What that left was the worst arrangement of it: nothing called the download route
                 * through any surface, so `pack_downloads` gained no rows, so the number was 0 for
                 * every tender and a buyer issuing an addendum was told "there is no direct notice
                 * owed" while every registered participant was owed exactly that.
                 *
                 * `invited_count` is the count of `request_invitations` rows, which is the table
                 * `app.invited_to_request` tests and the one registration writes to. It is read on
                 * the buyer's own connection, where `invitations_visibility` admits every row of its
                 * own tender, so it is the whole participant list and not a visible slice of it.
                 * This also fixes the understatement that pre-dates the branch: an invited supplier
                 * who never downloaded was never in the log either, and was owed notice all along.
                 */
                notifies={request.invited_count}
                /*
                 * And the log is still read, for the narrower job it now has. `downloaders.length`
                 * is how many of those participants have actually taken at least one file —
                 * evidence of what a bidder was shown, which is a different question from who must
                 * be told. It is never subtracted from the scope: a participant who has not
                 * downloaded yet is owed the addendum precisely because they have not.
                 *
                 * `oneShot` is gone with the model it belonged to. It counted addressees whose
                 * every fetch minted a fresh anonymous token, and `tokenReturned` is null for an
                 * organisation-attributed row — which since 0031 is the only kind there is — so
                 * `tokenReturned === false` cannot occur for any new row and the sentence it drove
                 * was permanently unreachable copy about visitors who can no longer exist.
                 */
                taken={downloaders.length}
                onChain={chainLinks.length > 0}
              />
            </div>
          ) : (
            <div className="panel">
              <div className="head">
                Add a document<span className="hint">before publication</span>
              </div>
              <AddPackDocument
                requestId={request.id}
                replaceable={documents.map((d) => ({
                  id: d.id,
                  filename: d.filename,
                  kind: d.kind,
                }))}
              />
            </div>
          )}

          {/*
            The addendum history, which until now had no source. Drawn from `addenda` and not from
            `pack_versions`: a version carries the root and the publication time, the addendum
            carries the *summary*, and the summary is what tells a bidder what moved.

            Who issued each one is absent, and it is withdrawn rather than hidden — 0026 revokes
            `SELECT (issued_by)` on this table from the application role, because the public page
            reads the same rows and the identity of a buyer's staff is no part of a tender notice.
            If this page ever needs to name the issuer, the way in is a later migration that grants
            the column back and decides what to do about the public audience at the same time.
          */}
          <div className="panel">
            <div className="head">
              Addenda issued
              <span className="hint">
                {addenda.length === 0 ? "none yet" : "numbered, oldest first"}
              </span>
            </div>
            {addenda.length === 0 ? (
              <div className="note">
                Nothing has amended this tender. The first addendum you issue is number 1, and every
                one after it is consecutive — the database computes the number, so there is no gap
                and no repeat for a bidder to argue about.
              </div>
            ) : (
              addenda.map((a) => (
                <div key={a.number} className="kv">
                  <span>Addendum {a.number}</span>
                  <b>{instant(a.issuedAt)}</b>
                  <span>What changed</span>
                  <b>{a.summary}</b>
                </div>
              ))
            )}
            {addenda.length > 0 && (
              <div className="note">
                This is what bidders read on the public pack page, verbatim and in this order. Each
                of these minted a version above, so the newest root is the pack as amended by all of
                them.
              </div>
            )}
          </div>

          <div className="panel">
            <div className="head">
              The clarification register
              <span className="hint">answered privately, disclosed to everyone at once</span>
            </div>
            <div className="note">
              A question from a bidder, your answer, and the moment the answer went out — three
              states and not two. You answer as questions arrive; the register goes out as a batch,
              so every bidder gets every answer at the same instant or no bidder gets any of it. An
              answer in one bidder's hands first is an unequal advantage, which is the whole reason
              this is not a reply box. <b>You are not told who asked</b>, and that is a privilege
              the database withholds rather than a field this page hides.
            </div>
            <ClarificationRegister
              requestId={request.id}
              rows={register.map((r) => ({
                id: r.id,
                question: r.question,
                answer: r.answer,
                // Formatted here, so the entry does not depend on the viewer's locale for a value
                // that is evidence of when an answer went out.
                publishedAt: r.publishedAt === null ? null : instant(r.publishedAt),
              }))}
            />
          </div>
        </div>

        <div className="right">
          <div className="panel">
            <div className="head">
              Published versions<span className="hint">oldest first</span>
            </div>
            {versions.length === 0 ? (
              <div className="note">
                Nothing is published for this tender. A version appears here the moment the pack is
                published, and a further one for each addendum.
              </div>
            ) : (
              versions.map((v) => (
                <div key={v.ordinal} className="kv">
                  <span>Version {v.ordinal}</span>
                  <b className="mono">{v.manifestRoot}</b>
                  <span>Published</span>
                  <b>{instant(v.publishedAt)}</b>
                  <span>Bidding closes</span>
                  <b>{instant(v.deadlineAt)}</b>
                  {/*
                    THE RUBRIC HASH THIS VERSION COMMITTED, shown per version because an addendum
                    mints a new one and may carry a different rubric. It is the value the evaluator
                    checks its scoring against and the value `checkAward` compares, so it belongs
                    beside the root rather than in prose elsewhere.
                  */}
                  <span>Scored against</span>
                  <b className="mono">{v.rubricHash}</b>
                </div>
              ))
            )}
          </div>

          {published ? (
            <div className="panel">
              <div className="head">
                What publication fixed<span className="hint">already done</span>
              </div>
              <div className="note">
                Version {latest.ordinal}'s root is a hash over the effective documents, the deadline
                and the rubric together. Suppliers are invited against it and a bid cites it, which
                is how a buyer can tell a bid priced against the current pack from one priced
                against an older version.
              </div>
              <div className="note">
                Two consequences worth knowing, because neither is reversible: this application has
                no route that unpublishes a pack, and while a published version exists this tender
                cannot be deleted at all — the database refuses the deletion rather than relying on
                anyone here to refuse it.
              </div>
            </div>
          ) : (
            <div className="panel">
              <div className="head">
                Publish the pack<span className="hint">not reversible</span>
              </div>
              <div className="note">
                Publishing hashes the documents above, the deadline you set and the scoring rubric
                into one root and records it as version 1. From that moment: this page cannot change
                the pack, a change travels as a numbered addendum, suppliers are invited against the
                root and bids are priced against it, and the tender can no longer be deleted.
                Nothing here unpublishes it.
              </div>
              <div className="note">
                {weights === null ? (
                  <>
                    <b>Bids are scored against the standard weights</b> — price 50, delivery 30,
                    quality 20 — and this pack commits to their hash,{" "}
                    <span className="mono-sm">{rubricHash === null ? "—" : short(rubricHash)}</span>
                    . Set your own below if those are not the right balance for this tender.
                  </>
                ) : (
                  <>
                    <b>Bids are scored against this tender's own weights</b> — price {weights.price}
                    , delivery {weights.delivery}, track record {weights.quality} — and this pack
                    commits to their hash,{" "}
                    <span className="mono-sm">{rubricHash === null ? "—" : short(rubricHash)}</span>
                    . Anyone can recompute that hash from the published criteria and check this
                    tender was scored against what it said it would be.
                  </>
                )}
              </div>
              {documents.length === 0 ? (
                <div className="note warn">
                  Add at least one document first. The pack is the legal object, and an empty one is
                  a tender nobody can bid against.
                </div>
              ) : (
                <PublishPack requestId={request.id} documentCount={documents.length} />
              )}
            </div>
          )}

          {/*
            THE WEIGHTS, SETTABLE ONLY WHILE THE PACK IS UNPUBLISHED.
            
            Publication hashes the documents, the closing date and the rubric into one root, and
            0045's trigger refuses a change to the rubric from the moment any version exists — so
            after publication this is a record and not a control. Drawing a form whose only outcome
            is a refusal is a defect rather than a safety net, which is the argument the two controls
            above already make for themselves.
          */}
          {!published && (
            <div className="panel">
              <div className="head">
                How bids will be scored<span className="hint">fixed at publication</span>
              </div>
              <div className="note">
                You set the balance; you do not invent the criteria. The evaluator reads a revealed
                bid and this deployment's own completed engagements — it does not read proposals and
                has no opinion it could not show its working for. A rubric's hash is a commitment
                the award is checked against, so a criterion nothing can measure would be a promise
                nobody could keep, and it is refused here rather than discovered after the bids are
                in.
              </div>
              {/*
                AN INVITE-ONLY TENDER CANNOT PUBLISH ITS CRITERIA, so it cannot commit to criteria
                of its own. Said here rather than only at publication, because by then the buyer has
                chosen a closing date and added documents — and the refusal would arrive at the one
                moment the pack is about to become unchangeable.
              */}
              {request.invite_only && (
                <div className="note warn">
                  This tender is invite-only, so it publishes no public notice — and there is
                  nowhere to publish criteria a bidder or an auditor could check an award against.
                  Weights of its own cannot be committed: the evaluator would have nothing to fetch,
                  the hashes could never match, and the tender could only be closed with no award.
                  Advertise it publicly to set your own, or leave the standard weights, which need
                  no publication because they are what every tender falls back to.
                </div>
              )}
              <RubricWeights requestId={request.id} initial={weights} />
            </div>
          )}

          <div className="panel">
            <div className="head">
              What a kind means<span className="hint">three, and they differ</span>
            </div>
            <div className="note">
              <b>Reference</b> is read-only material: the specification, drawings, conditions of
              contract. <b>Returnable</b> is a template the bidder completes and submits back: the
              form of tender, the pricing schedule. <b>Process</b> changes during the tender: the
              question-and-answer register, addenda.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * A stored rubric as the three whole percentages the form edits, or null for the standard weights.
 *
 * NULL FOR ANYTHING UNEXPECTED, including a rubric that is well-formed but names criteria this
 * deployment cannot score. The page then shows the standard weights and the publish control refuses
 * with the reason — which is a better place to meet that than a form pre-filled from a document
 * that cannot be published.
 *
 * Basis points back to percentages, which is exact in this direction: the form only ever produces
 * whole percentages, so every weight it stored is a multiple of 100 bps.
 */
function weightsOf(value: unknown): { price: number; delivery: number; quality: number } | null {
  if (value === null || value === undefined) return null;
  try {
    const rubric = checkPublishable(value);
    const bps = (id: string) =>
      Math.round((rubric.criteria.find((c) => c.id === id)?.weightBps ?? 0) / 100);
    return { price: bps("price"), delivery: bps("delivery"), quality: bps("quality") };
  } catch {
    return null;
  }
}
