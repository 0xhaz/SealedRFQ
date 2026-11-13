import { Header } from "@/components/site/Header";
import {
  publicAddenda,
  publicClarifications,
  publicPackDocuments,
  publicPackVersions,
  publicTender,
} from "@sealedrfq/db/publicPack";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";

export const dynamic = "force-dynamic";

const short = (s: string) => `${s.slice(0, 10)}…${s.slice(-6)}`;
const instant = (d: Date) => new Date(d).toISOString().replace(".000Z", "Z");

/**
 * The published pack, for anybody.
 *
 * This is the page the spec means by "Publication to the pack page is the primary notification and
 * direct notice the secondary". It is not a summary of a tender — it is where the instruments are
 * *served*: the documents a bid is priced against, the manifest root a bid cites, the numbered
 * addenda that amended it and the clarification answers that were disclosed to every bidder at
 * once. A bidder who never receives an email must still be able to arrive here and find everything
 * it is held to.
 *
 * NO ENTITLEMENT TEST IN THIS FILE, which is the one thing to understand before editing it. The six
 * accessors in `@sealedrfq/db/publicPack` run on `withTenant(null, null)` — a transaction in which
 * every policy term that consults a session is false — and what comes back is exactly what migration
 * 0026's public policies admit: a published, not-invite-only tender, and for the register only the
 * answers whose `published_at` is set. `packages/db/src/publicPack.ts` sets out at length why that
 * rule is not restated in the accessors, and the same argument reaches this page: a
 * `published_at !== null` filter, an `invite_only` check or a publication check here would make
 * `packages/db/test/publicPack.test.ts`'s proofs pass with the policies deleted from the database.
 * Those tests delete a policy term and watch a forbidden read succeed; they only mean that while the
 * policy is the only layer. **So this page reads what the accessor returns and renders it.**
 * `test/publicTenderPage.test.ts` fails if a filter is added here.
 *
 * "NO SUCH PUBLIC TENDER" IS A STATE, NOT AN ERROR, and it is one state covering four. A request id
 * that is not a uuid, a well-formed uuid nothing matches, a tender that exists and is invite-only,
 * and a tender that exists and has not been published all produce `null` from `publicTender` and all
 * arrive at the same `not-found.tsx` with the same 404 and the same words. That is deliberate: a
 * buyer assembling a pack for a contract it has not announced has a commercial interest in nobody
 * knowing it exists, and "that exists but is not published yet" tells them. There is no branch in
 * this file that can distinguish them, because there is nothing in `null` to distinguish them by.
 */

/**
 * Memoised so `generateMetadata` and the page below ask once per request rather than twice.
 * `force-dynamic` means the memo lives for one request and no longer, which is what it is for.
 */
const tenderOnce = cache(publicTender);

/**
 * The tab's title, and the one place a four-way absence could leak through a header instead of a
 * body: a page title is as much of a disclosure as a page, and a crawler reads it first. So all
 * four absent states get the same neutral title.
 *
 * `noindex, nofollow` ON BOTH BRANCHES, AND THE SECOND WORD IS THE LOAD-BEARING ONE. A found
 * tender's page carries a download link per document, and a fetch of one of those links **writes a
 * row** into `pack_downloads` — a table with no UPDATE and no DELETE path through the application
 * role, feeding the list the buyer uses to decide who an addendum must reach. A crawler keeps no
 * cookies, so each pass mints a fresh token and adds another phantom anonymous supplier,
 * permanently, with nobody having done anything. `nofollow` is what stops a compliant crawler
 * discovering those urls at all; `rel="nofollow"` on the anchors themselves says it again per link,
 * and `app/robots.ts` disallows the path for a crawler that found it some other way.
 *
 * So `index: false` here is **not** a statement that an open tender should be invisible. Whether an
 * openly-advertised tender is discoverable through a search engine is the product decision 0026
 * defers by name, and until somebody takes it the conservative answer holds — the pack is reachable
 * by its url with no account either way, which is what the spec requires. Reversing it means
 * deciding what to do about the download links first, not deleting this line.
 */
const UNINDEXED = { index: false, follow: false } as const;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ request: string }>;
}): Promise<Metadata> {
  const tender = await tenderOnce((await params).request);
  if (!tender) return { title: "Tender — SealedRFQ", robots: UNINDEXED };
  return {
    title: `${tender.title} — ${tender.type} — SealedRFQ`,
    description: `The published document pack for ${tender.type} "${tender.title}", including its addenda and its disclosed clarification register.`,
    robots: UNINDEXED,
  };
}

export default async function Page({ params }: { params: Promise<{ request: string }> }) {
  const { request: requestId } = await params;

  /*
   * Five reads at once, and all five are issued before the tender is known to exist. That costs
   * four queries on a miss and buys one round trip on a hit — and it also means the three
   * indistinguishable states take the same work rather than one of them returning early. The
   * accessors answer `[]` for a tender they may not see, so nothing here depends on the order.
   */
  const [tender, documents, versions, addenda, register] = await Promise.all([
    tenderOnce(requestId),
    publicPackDocuments(requestId),
    publicPackVersions(requestId),
    publicAddenda(requestId),
    publicClarifications(requestId),
  ]);
  if (!tender) notFound();

  /*
   * The newest version by ordinal, which is the one a current bid cites. `pack_versions` has a row
   * only because somebody published, so "has a version" *is* "is published" — the discriminator the
   * data layer and migration 0022 both use, and the same reduction the buyer's own pack page makes.
   * No flag here to fall out of step with it, and no filter: this picks a maximum out of what the
   * accessor returned, it does not decide what the accessor may return.
   */
  const current = versions.reduce<(typeof versions)[number] | null>(
    (best, v) => (best === null || v.ordinal > best.ordinal ? v : best),
    null,
  );

  return (
    <div className="shell">
      <Header />

      <section className="desk-head">
        <h2 className="section-title">
          {tender.title} <span className="badge p-award">{tender.type}</span>
        </h2>
        <p className="desk-head-sub">
          {tender.status === "open"
            ? "This tender is open. Everything a bid is priced against is on this page."
            : `This tender is ${tender.status}. The pack stays published, because it is the record of what bidders were asked to price.`}{" "}
          {current === null
            ? null
            : `Current version ${current.ordinal}, published ${instant(current.publishedAt)}. Bidding closes ${instant(current.deadlineAt)}.`}
        </p>
        {/*
          THE NOTICE SAYS WHAT IS RECORDED, AND THE BEHAVIOUR WAS CHANGED TO MATCH IT RATHER THAN
          THE OTHER WAY ROUND.

          It used to say that taking a document records "an opaque token in a cookie and nothing
          else about you". For a signed-in visitor that was false: the route read
          `sessionTenant()`, which answers for any session and asks for no relation to the tender,
          and wrote that organisation permanently into the buyer's downloader list. So a rival who
          merely looked was disclosed to the buyer, in the one record this schema works hardest to
          withhold, while this paragraph told them the opposite in bold.

          Rewriting the sentence to admit the disclosure would have been accurate and would still
          have published a rival's interest, which the spec does not permit — "Identifying yourself
          is optional". So the route stopped recording an unrelated organisation, and this is the
          sentence for what it does record. Both halves are true of the two audiences that exist:
          somebody already part of this tender has identified itself to it, and everybody else is a
          token.
        */}
        <div className="note">
          <b>You do not need an account to read this.</b> This tender is advertised openly, so its
          pack, its addenda and its disclosed clarification answers are served to anyone, with no
          account and no registration.
          <br />
          <b>What taking a document records.</b> One row saying which file was taken and when,
          against an opaque random token that this site puts in a cookie scoped to this tender — no
          name, no address, nothing derived from either, and nothing that links you between
          tenders. Its only purpose is that the buyer can reach you directly if the tender is
          amended. That log is append-only: the buyer cannot prune it, which is what stops anyone
          shrinking the list an amendment has to reach.
          <br />
          <b>The one exception, and it is not a stranger.</b> If you are signed in as the buying
          organisation or as a supplier invited to this tender, the row names your organisation
          instead of a token — you are already known to this tender and already owed direct notice.
          Any other signed-in visitor is recorded as a token, exactly like a visitor with no
          account: looking at a published pack does not tell the buyer who you are.
          <br />
          Publication to this page is the notice that counts; direct notice is the courtesy on top
          of it, so come back here before you submit.
        </div>
      </section>

      <div className="grid">
        <div className="col">
          <div className="panel">
            <div className="head">
              The documents
              <span className="hint">
                {current === null ? "as published" : `as at version ${current.ordinal}`}
              </span>
            </div>
            {documents.length === 0 ? (
              <div className="note">
                This pack has no documents. Nothing is being withheld from you — a pack with no
                documents cannot be published, so if you are reading this something is wrong on our
                side and not on yours.
              </div>
            ) : (
              <table className="ledger">
                <thead>
                  <tr>
                    <th>File</th>
                    <th>Kind</th>
                    <th>Content hash</th>
                    <th />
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
                      <td>
                        {/*
                          A plain anchor and not next/link: this is a file, and the client router
                          would try to treat the response as a navigation. `download` asks the
                          browser to save rather than navigate, which is also what the route's own
                          Content-Disposition says — said in both places because the attribute is a
                          hint and the header is the answer.

                          `rel="nofollow"` because a fetch of this href WRITES A ROW. `download` is
                          a browser hint and no part of any crawl directive, so without this a
                          compliant crawler follows the link, takes the file, and leaves a permanent
                          phantom anonymous supplier in the buyer's addendum notification scope —
                          `pack_downloads` has no UPDATE and no DELETE path through this role, and
                          crawlers keep no cookies, so it is a new phantom every pass. Said here per
                          link as well as in the page's `noindex, nofollow` metadata and in
                          `app/robots.ts`, because the three are read at three different moments and
                          only the last prevents the fetch.
                        */}
                        <a
                          className="linklike"
                          href={`/tender/${tender.id}/download/${d.id}`}
                          rel="nofollow"
                          download
                        >
                          download
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="note">
              The hash beside each file is the SHA-256 of its bytes, and it is what the version root
              above commits to. Take the hash of what you downloaded and compare: if it matches, you
              hold the file this tender published and not a copy somebody edited.
            </div>
          </div>

          <div className="panel">
            <div className="head">
              Addenda<span className="hint">numbered, oldest first</span>
            </div>
            {addenda.length === 0 ? (
              <div className="note">
                Nothing has amended this tender. An addendum would appear here, numbered from 1, the
                moment it was issued.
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
                An addendum is the only instrument that may change a published pack, and each one
                mints the version whose root covers the result. So "I priced the pack as amended by
                addenda 1 to {addenda.length}" has a referent, and the documents above are the pack
                as amended by all of them.
              </div>
            )}
          </div>

          <div className="panel">
            <div className="head">
              The clarification register
              <span className="hint">disclosed to every bidder at the same moment</span>
            </div>
            {register.length === 0 ? (
              <div className="note">No clarification has been disclosed on this tender yet.</div>
            ) : (
              register.map((r, i) => (
                <div key={r.id} className="kv">
                  <span>Question {i + 1}</span>
                  <b>{r.question}</b>
                  <span>Answer</span>
                  <b>{r.answer ?? "—"}</b>
                  <span>Disclosed</span>
                  <b>{r.publishedAt === null ? "—" : instant(r.publishedAt)}</b>
                </div>
              ))
            )}
            <div className="note">
              You are not told who asked, and neither is the buyer — the database does not hold that
              where anything can read it. An answer reaches this page as part of a batch, so every
              bidder reads every answer at the same instant: an answer in one bidder's hands first
              would be an unequal advantage, which is the whole reason this is a register and not a
              reply.
            </div>
          </div>
        </div>

        <div className="right">
          <div className="panel">
            <div className="head">
              Published versions<span className="hint">oldest first</span>
            </div>
            {versions.length === 0 ? (
              <div className="note">No version of this pack is published.</div>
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

          <div className="panel">
            <div className="head">
              What the root is for<span className="hint">cite it with your bid</span>
            </div>
            <div className="note">
              A version's root is one hash over the effective documents, the closing date and the
              scoring rubric together. A bid cites the root it was priced against, which is how the
              buyer can tell a bid priced against the current pack from one priced against a
              superseded version — and how you can show which pack you answered if the tender is
              amended after you submit.
            </div>
            <div className="note">
              Every version ever published is listed, and a document that an addendum replaced stays
              downloadable by its own link even though it is not in the list above. That is
              deliberate: "which version did this bid answer?" is only answerable while the older
              bytes are still there.
            </div>
          </div>

          <div className="panel">
            <div className="head">
              What a kind means<span className="hint">three, and they differ</span>
            </div>
            <div className="note">
              <b>Reference</b> is read-only material: the specification, drawings, conditions of
              contract. <b>Returnable</b> is a template you complete and submit back: the form of
              tender, the pricing schedule. <b>Process</b> changes during the tender: this register,
              the addenda.
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
