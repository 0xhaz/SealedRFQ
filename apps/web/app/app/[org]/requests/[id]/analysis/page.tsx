import {
  type AnalysisSource,
  type VerifiedAnalysis,
  type VerifiedStatement,
  describeRejection,
  requestAnalysis,
  sourcesFromResponses,
} from "@/lib/v2/copilot";
import {
  type UnreadableDocument,
  analysisSourcesFromDocuments,
} from "@/lib/v2/documentText";
import { requireOrg } from "@/lib/v2/tenant";
import { documentsForRequest, getDocument } from "@sealedrfq/db/documents";
import { getRequest, responsesFor } from "@sealedrfq/db/workspace";
import Link from "next/link";
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

/**
 * The buyer copilot's one surface: what the market said, and a draft tender to edit.
 *
 * Three things about this page are deliberate and worth saying out loud, because each of them is a
 * thing a procurement tool of this shape usually gets wrong.
 *
 * It ranks nothing. There is no column of scores, no "recommended supplier", and no ordering of the
 * respondents, because gate G8 says AI cannot award, release escrow or change criteria. Scoring
 * happens in the evaluator, against a rubric the buyer published and hashed before bidding opened,
 * and it can be recomputed by anyone holding the same bids. Nothing on this page can be.
 *
 * Every quote shown here has been found in the response it is attributed to, on this machine, at the
 * moment of rendering — not by the service that produced the analysis. A sentence whose sources all
 * failed that check is not shown at all, and the count of what was removed is printed next to what
 * was kept, so the page never reads cleaner than the analysis was.
 *
 * Running it is an explicit act, behind a button rather than a link, because it sends every response
 * to a model and costs money each time. Nothing is stored: there is no table for an analysis, so a
 * second run is a second model call and the page says so.
 */
export default async function AnalysisPage({
  params,
  searchParams,
}: {
  params: Promise<{ org: string; id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { org, id } = await params;
  const sp = await searchParams;
  const { userId, orgId, orgSegment } = await requireOrg(org);

  const request = await getRequest(userId, orgId, id);
  // Invisible and absent are the same answer, as on the request page: a request you were not
  // invited to must not be distinguishable from one that does not exist.
  if (!request) notFound();
  // An invited supplier can see the RFI. It may not read everyone else's answers to it, and this
  // page is built out of exactly that, so for them it does not exist either.
  if (request.org_id !== orgId) notFound();

  const backHref = `/app/${orgSegment}/requests/${request.id}`;
  if (request.type !== "RFI") {
    return (
      <>
        <section className="desk-head">
          <h2 className="section-title">Analysis</h2>
          <p className="desk-head-sub">
            The copilot reads answers to a request for information. This is {aOrAn(request.type)}{" "}
            {request.type}, where answers are priced and binding: they are scored by the evaluator
            against the rubric published with the tender, not read by a model.{" "}
            <Link className="linklike" href={backHref}>
              Back to the request
            </Link>
            .
          </p>
        </section>
      </>
    );
  }

  const responses = await responsesFor(userId, orgId, request.id);
  const answerSources = sourcesFromResponses(responses);
  // Listed on every load, which is one indexed query. Opening them is not: decrypting every
  // attachment and running a PDF parser over it to draw a table would make looking at this page
  // cost as much as using it, so that waits for the button.
  const documents = await documentsForRequest(userId, orgId, request.id);
  const run = (Array.isArray(sp.run) ? sp.run[0] : sp.run) === "1";

  let documentSources: AnalysisSource[] = [];
  let unreadable: UnreadableDocument[] = [];
  if (run) {
    ({ sources: documentSources, unreadable } = await analysisSourcesFromDocuments(
      documents,
      (id) => getDocument(userId, orgId, id),
    ));
  }
  // Answers first, then documents, so an answer's alias does not move when an attachment turns out
  // to be unreadable. A document whose text was never recovered is not in here at all: it would
  // otherwise reach the model under an alias and be able to accept any citation, which is the
  // fabrication the citation gates exist to catch.
  const sources = [...answerSources, ...documentSources];
  const result = run
    ? await requestAnalysis({ rfiId: request.id, title: request.title, sources })
    : null;

  return (
    <>
      <section className="desk-head">
        <h2 className="section-title">{request.title}</h2>
        <p className="desk-head-sub">
          What this RFI&rsquo;s answers say, and a draft tender you edit and approve.{" "}
          <Link className="linklike" href={backHref}>
            Back to the request
          </Link>
          .
        </p>
      </section>

      <div className="grid">
        <div className="col">
          {result?.status === "unavailable" && (
            <div className="panel">
              <div className="head">No analysis</div>
              <div className="note" style={{ margin: "0 20px 18px" }}>
                {result.reason}
              </div>
            </div>
          )}

          {result?.status === "ok" ? (
            <>
              <Analysis analysis={result.analysis} />
              <WhatWasRead sources={sources} unreadable={unreadable} />
            </>
          ) : (
            <div className="panel">
              <div className="head">
                Run the copilot
                <span className="hint">{countOf(answerSources.length, documents.length)}</span>
              </div>
              <div className="note" style={{ margin: "0 20px 14px" }}>
                {answerSources.length === 0 && documents.length === 0
                  ? "Nobody has answered this RFI and nothing is attached to it, so there is nothing to read. Invited suppliers see it in their own organisation."
                  : "This sends the full text of every answer below, and of every attached document whose text can be read, to Anthropic’s API in one request, over TLS. It sends nothing else: not the suppliers’ names, not the filenames, not your organisation. Each source is seen as S1, S2 and so on. The text is not logged and not written to disk. Each run is a fresh model call, because no analysis is kept."}
              </div>
              {documents.length > 0 && (
                /* The one disclosure a buyer cannot be allowed to infer. An answer was written to
                   be read by this buyer; an attached quotation was not necessarily written to be
                   read by anyone else, and is far more likely to carry a third party's or a
                   person's details. It is said here, before the button, in these words. */
                <div className="note warn">
                  <p className="prose-p">
                    Attached documents are included. A supplier&rsquo;s own file may hold names,
                    contact details, sub-contractors and prices nobody vetted for this purpose, and
                    all of its text is sent. Nothing here can read a name out of a letterhead and
                    strip it. If a document should not leave this machine, detach it before running
                    this.
                  </p>
                </div>
              )}
              {(answerSources.length > 0 || documents.length > 0) && (
                <>
                  <table className="ledger">
                    <thead>
                      <tr>
                        <th>Source</th>
                        <th>Length</th>
                      </tr>
                    </thead>
                    <tbody>
                      {answerSources.map((s, i) => (
                        <tr key={s.id}>
                          <td>
                            <b>{s.label}</b>{" "}
                            <span className="muted mono-sm">answer, sent as S{i + 1}</span>
                          </td>
                          <td className="mono-sm">{s.text.length} characters</td>
                        </tr>
                      ))}
                      {documents.map((d) => (
                        <tr key={d.id}>
                          <td>
                            <b>{d.filename.trim() || "an attachment with no name"}</b>{" "}
                            <span className="muted mono-sm">document</span>
                          </td>
                          <td className="mono-sm">read when you run this</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {documents.length > 0 && (
                    <div className="note" style={{ margin: "14px 20px 0" }}>
                      Documents are opened only when you press the button, and only PDFs with a text
                      layer and plain text files can be read. A scan, an image or a format this
                      cannot open is left out and named afterwards, never guessed at.
                    </div>
                  )}
                  {/* A form, not a link: a link gets prefetched, and a prefetch here would spend
                      money on a model call nobody asked for. */}
                  <form method="get" style={{ padding: "14px 20px 18px" }}>
                    <input type="hidden" name="run" value="1" />
                    <button className="btn btn-primary" type="submit">
                      Read the sources and draft an RFQ
                    </button>
                  </form>
                </>
              )}
            </div>
          )}
        </div>

        <div className="right">
          <div className="panel">
            <div className="head">What this does not do</div>
            <div className="note" style={{ margin: "0 20px 18px" }}>
              <p className="prose-p">
                It does not score, rank or compare the respondents, and it never names a preferred
                one. It cannot: the model is not told who wrote which answer, and anything in its
                output that scores or singles out a respondent causes the whole analysis to be
                refused rather than tidied up.
              </p>
              <p className="prose-p">
                Scoring belongs to the evaluator, which weighs revealed bids against the rubric
                hashed on-chain before bidding opened, and whose arithmetic a losing supplier can
                repeat. This page produces a draft and nothing binding.
              </p>
              <p className="prose-p">
                The criteria below, if there are any, are a suggestion. Nothing is published or
                hashed until you set them yourself.
              </p>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

function Analysis({ analysis }: { analysis: VerifiedAnalysis }) {
  const { draft } = analysis;
  return (
    <>
      <div className="panel">
        <div className="head">
          What the answers say
          <span className="hint">{analysis.model}</span>
        </div>
        {analysis.findings.length === 0 ? (
          <div className="note" style={{ margin: "0 20px 18px" }}>
            Nothing survived the citation check. Every statement the model made cited something that
            could not be found in these answers, so none of it is shown.
          </div>
        ) : (
          <div style={{ padding: "0 20px 18px" }}>
            {analysis.findings.map((f) => (
              <div key={f.topic} className="qa">
                <div className="stack-label">
                  <b>{f.topic}</b>
                </div>
                <p className="prose-p">{f.statement}</p>
                <Citations statement={f} />
              </div>
            ))}
          </div>
        )}
        <Removals analysis={analysis} />
      </div>

      <div className="panel">
        <div className="head">
          Draft RFQ
          <span className="hint">yours to edit; nothing is published</span>
        </div>
        <div style={{ padding: "0 20px 18px" }}>
          <div className="kv">
            <span className="k">Title</span>
            <span>{draft.title || "\u2014 none proposed \u2014"}</span>
          </div>
          <div className="stack-label">
            <b>Scope</b>
          </div>
          <p className="prose-p">{draft.scope.statement || "\u2014 none proposed \u2014"}</p>
          <Citations statement={draft.scope} />

          <div className="stack-label">
            <b>Requirements</b>
          </div>
          {draft.requirements.length === 0 ? (
            <p className="prose-p muted">
              None are shown. A requirement with no checkable source is not safe to put in front of
              you for approval, so any the model offered without one were removed.
            </p>
          ) : (
            <ol>
              {draft.requirements.map((r) => (
                <li key={r.statement} style={{ marginBottom: 10 }}>
                  <p className="prose-p">{r.statement}</p>
                  <Citations statement={r} />
                </li>
              ))}
            </ol>
          )}

          <div className="stack-label">
            <b>Criteria</b>
          </div>
          <p className="prose-p muted">{draft.criteriaNote || "You set the criteria."}</p>
          {draft.proposedCriteria && (
            <table className="ledger">
              <thead>
                <tr>
                  <th>Criterion</th>
                  <th>Weight</th>
                  <th>Better when</th>
                </tr>
              </thead>
              <tbody>
                {draft.proposedCriteria.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <b>{c.label}</b> <span className="muted mono-sm">{c.id}</span>
                    </td>
                    <td className="mono-sm">{c.weightBps / 100}%</td>
                    <td>{c.direction === "lower_is_better" ? "lower" : "higher"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {draft.openQuestions.length > 0 && (
            <>
              <div className="stack-label">
                <b>The RFI did not answer</b>
              </div>
              <ul>
                {draft.openQuestions.map((q) => (
                  <li key={q}>{q}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      </div>
    </>
  );
}

/** Every citation shown has been found in the named answer, here, just now. */
function Citations({ statement }: { statement: VerifiedStatement }) {
  if (statement.citations.length === 0 && statement.rejected.length === 0) return null;
  return (
    <>
      {statement.citations.map((c) => (
        <div key={`${c.sourceId}:${c.quote}`} className="qa-a">
          <b>{c.label}</b>
          {c.kind === "document" ? " (document)" : ""}: <q>{c.quote}</q>
        </div>
      ))}
      {statement.rejected.length > 0 && (
        <div className="flags" style={{ marginTop: 8 }}>
          {statement.rejected.map((r, i) => (
            <span key={`${r.reason}:${r.claimedSourceId}:${i}`} className="flag">
              dropped: {describeRejection(r)}
            </span>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * What was taken away, printed next to what was kept.
 *
 * A page that showed only the survivors would read as a clean analysis of a clean run. The honest
 * version says how much the model offered that nothing could back up, because that number is how a
 * buyer judges whether to trust the rest of it.
 */
function Removals({ analysis }: { analysis: VerifiedAnalysis }) {
  if (analysis.rejected.length === 0 && analysis.removed.length === 0) {
    return (
      <div className="note" style={{ margin: "0 20px 18px" }}>
        Every citation resolved to words that are in these answers.
      </div>
    );
  }
  return (
    <div className="note warn">
      <p className="prose-p">
        {analysis.rejected.length} citation
        {analysis.rejected.length === 1 ? "" : "s"} could not be found in the answers they named and
        {analysis.rejected.length === 1 ? " was" : " were"} dropped.
        {analysis.removed.length > 0 &&
          ` ${analysis.removed.length} statement${analysis.removed.length === 1 ? "" : "s"} lost every source and ${analysis.removed.length === 1 ? "was" : "were"} removed:`}
      </p>
      {analysis.removed.length > 0 && (
        <ul>
          {analysis.removed.map((r, i) => (
            <li key={`${r.what}:${i}`}>
              <b>{r.what}</b> — {r.why}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * What was actually read, and what was not.
 *
 * The analysis above is only as good as its corpus, and the corpus is no longer "the answers" — it
 * is the answers plus whichever attachments turned out to be readable. A buyer who cannot see which
 * documents were left out would read a partial analysis as a complete one, and the documents most
 * likely to be left out are scans, which are also the ones most likely to be a signed quotation.
 */
function WhatWasRead({
  sources,
  unreadable,
}: {
  sources: AnalysisSource[];
  unreadable: UnreadableDocument[];
}) {
  return (
    <div className="panel">
      <div className="head">
        What was read
        <span className="hint">{countOf(sources.filter((s) => s.kind === "response").length, sources.filter((s) => s.kind === "document").length)}</span>
      </div>
      <table className="ledger">
        <thead>
          <tr>
            <th>Source</th>
            <th>Sent as</th>
          </tr>
        </thead>
        <tbody>
          {sources.map((s, i) => (
            <tr key={s.id}>
              <td>
                <b>{s.label}</b>{" "}
                <span className="muted mono-sm">{s.kind === "document" ? "document" : "answer"}</span>
              </td>
              <td className="mono-sm">
                S{i + 1} &middot; {s.text.length} characters
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {unreadable.length > 0 && (
        <div className="note warn">
          <p className="prose-p">
            {unreadable.length === 1
              ? "One attached document could not be read, so it was not sent and nothing above is based on it:"
              : `${unreadable.length} attached documents could not be read, so they were not sent and nothing above is based on them:`}
          </p>
          <ul>
            {unreadable.map((u) => (
              <li key={u.id}>
                <b>{u.label}</b> &mdash; {u.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** "3 answers and 1 document to read", without the plurals going wrong at one of anything. */
function countOf(answers: number, documents: number): string {
  const parts = [`${answers} ${answers === 1 ? "answer" : "answers"}`];
  if (documents > 0) parts.push(`${documents} ${documents === 1 ? "document" : "documents"}`);
  return `${parts.join(" and ")} to read`;
}

const aOrAn = (type: string) => (/^[AEIOU]/.test(type) ? "an" : "a");
