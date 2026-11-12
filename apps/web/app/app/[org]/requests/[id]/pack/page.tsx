import { requireOrgAdmin } from "@/lib/v2/tenant";
import { downloadersFor } from "@sealedrfq/db/packAccess";
import { clarificationsFor } from "@sealedrfq/db/packClarifications";
import { effectivePackDocuments, packVersions } from "@sealedrfq/db/packs";
import { getRequest } from "@sealedrfq/db/workspace";
import { STANDARD_RUBRIC, hashScoringRubric } from "@sealedrfq/shared";
import Link from "next/link";
import { notFound } from "next/navigation";
import { IssueAddendum } from "./AddendumControls";
import { ClarificationRegister } from "./ClarificationControls";
import { AddPackDocument, PublishPack } from "./PackControls";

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
   * Four reads, all under the same policies. `clarificationsFor` returns undisclosed answers to the
   * buyer and only disclosed ones to anybody else — the row-level policy decides that, not this
   * page — and `downloadersFor` is the buyer's alone, so a bidder's administrator who reached this
   * page would see an empty list rather than which rivals are pricing the work.
   */
  const [documents, versions, register, downloaders] = await Promise.all([
    effectivePackDocuments(userId, orgId, id),
    packVersions(userId, orgId, id),
    clarificationsFor(userId, orgId, id),
    downloadersFor(userId, orgId, id),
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
  const rubricHash = hashScoringRubric(STANDARD_RUBRIC);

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
                notifies={downloaders.length}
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
                <b>Bids are scored against the standard rubric</b> — price 50, delivery 30, quality
                20 — and this pack commits to its hash,{" "}
                <span className="mono-sm">{short(rubricHash)}</span>. You cannot set criteria per
                tender yet, so this is said rather than implied: the weights are not yours to choose
                here, and every pack published carries these.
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
