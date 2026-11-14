import { Header } from "@/components/site/Header";
import { publicAddenda, publicPackVersions, publicTender } from "@sealedrfq/db/publicPack";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";

export const dynamic = "force-dynamic";

const instant = (d: Date) => new Date(d).toISOString().replace(".000Z", "Z");

/**
 * The public notice of a tender: what is being asked for, when bidding closes, and what has
 * changed since it was advertised. Not the pack.
 *
 * THE LINE THIS PAGE SITS ON. The supplier participation design settles it as decision 2 — "A public
 * notice, a gated pack" — and its access model table is the shape of this file: the request's own
 * facts, `pack_versions` and `addenda` are public; `pack_documents` and their bytes, and the
 * clarification register, require a registered company. Migration 0031 is that line in the database,
 * as two dropped policies.
 *
 * WHAT WAS HERE BEFORE AND IS NOT. This page used to serve the documents, with a download link per
 * file, and the disclosed clarification register. Both are gone, and the panel that replaced them
 * says what registering buys. The design supersedes the anonymous-download model by name: "the
 * documents themselves, and the clarification register, require a registered company."
 *
 * AND WHAT 0032 ADDED, WHICH IS THE PART THAT MAKES THIS A NOTICE. `app.public_tender` serves five
 * columns instead of four: the fifth is `description`, the scope the buyer wrote. Until it landed,
 * this page explained a gate and never said what the tender was for — the access model's first row
 * ("Request: type, title, **description** …  ✅") was the one line of the table this file could not
 * satisfy. The panel that carries it is the first in the left column on purpose, above the
 * registration call to action and above the version history: read what is wanted, then decide
 * whether to put your company's name on the participant list for the documents. That order is
 * asserted in `test/publicTenderSurface.test.ts`, because an edit that moved it below the roots
 * would leave every string on this page intact.
 *
 * AND WHY THE ADDENDA STAYED WHEN THE DOCUMENTS DID NOT, because this is the asymmetry a reader will
 * want explained and the page itself has to be honest about it. "**Staleness visibility.** A
 * supplier assessing the notice must be able to see the requirement has moved, even behind a gated
 * pack." Without the addendum history a supplier reads a notice, decides the work is worth pursuing,
 * registers, and only then discovers that the requirement moved — possibly before they arrived. The
 * binding apparatus exists to detect a bid priced against a superseded pack; hiding the history here
 * would manufacture that staleness rather than measure it.
 *
 * NO ENTITLEMENT TEST IN THIS FILE, which is the one thing to understand before editing it. The
 * three accessors in `@sealedrfq/db/publicPack` run on `withTenant(null, null)` — a transaction in
 * which every policy term that consults a session is false — and what comes back is exactly what
 * 0026's two surviving public policies admit: a published, not-invite-only tender's versions and
 * addenda. `packages/db/src/publicPack.ts` sets out at length why that rule is not restated in the
 * accessors, and the same argument reaches this page: an `invite_only` check or a publication check
 * here would make `packages/db/test/publicPack.test.ts`'s proofs pass with the policies deleted from
 * the database. Those tests mutate a policy and watch a forbidden read succeed; they only mean that
 * while the policy is the only layer. **So this page reads what the accessor returns and renders
 * it.** `test/publicTenderSurface.test.ts` fails if a filter is added here.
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
 * `noindex, nofollow` ON BOTH BRANCHES, AND THE SECOND WORD IS NO LONGER THE LOAD-BEARING ONE — read
 * this before deleting either, because the reason has changed and the conclusion has not.
 *
 * It used to be `nofollow` that mattered: this page carried a download link per document, a fetch of
 * one of those links **wrote a row** into `pack_downloads`, and a crawler keeps no cookies, so every
 * pass minted a fresh token and added another phantom anonymous supplier to the list a buyer uses to
 * decide who an addendum must reach. 0031 removed the links — the documents are not served to
 * anybody without an account, so there is nothing here for a crawler to follow and no row it can
 * forge. That hazard is **removed rather than mitigated**, which is also why `app/robots.ts`'s
 * `Disallow` on `/tender/` now defends nothing. Neither is deleted in this change: they are a
 * separate decision from the behaviour change, and the one they turn on is the one 0026 deferred by
 * name — whether an openly advertised tender *should* be discoverable through a search engine.
 *
 * So `index: false` is still **not** a statement that an open tender should be invisible. Until
 * somebody takes that product decision the conservative answer holds, and the notice is reachable by
 * its url with no account either way, which is what the design requires. Reversing it is now one
 * line here and one in `app/robots.ts`, with no download link to think about first.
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
    description: `The public notice for ${tender.type} "${tender.title}", including its closing date and the addenda that have amended it.`,
    robots: UNINDEXED,
  };
}

export default async function Page({ params }: { params: Promise<{ request: string }> }) {
  const { request: requestId } = await params;

  /*
   * Three reads at once, and all three are issued before the tender is known to exist. That costs
   * two queries on a miss and buys one round trip on a hit — and it also means the four
   * indistinguishable states take the same work rather than one of them returning early. The
   * accessors answer `[]` for a tender they may not see, so nothing here depends on the order.
   */
  const [tender, versions, addenda] = await Promise.all([
    tenderOnce(requestId),
    publicPackVersions(requestId),
    publicAddenda(requestId),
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
            ? "This tender is open. What it asks for, when it closes and what has changed since it was advertised are on this page."
            : `This tender is ${tender.status}. The notice stays published, because it is the record of what bidders were asked to price.`}{" "}
          {current === null
            ? null
            : `Current version ${current.ordinal}, published ${instant(current.publishedAt)}. Bidding closes ${instant(current.deadlineAt)}.`}
        </p>
        {/*
          THE NOTICE SAYS WHERE THE LINE IS, AND THE BEHAVIOUR WAS CHANGED FIRST RATHER THAN THE
          SENTENCE.

          It used to say, in bold, that a visitor needed no account to read the pack, and that
          taking a document recorded "an opaque random token" and nothing about them. Both were
          true of the system as built and neither is true of this one: the documents and the
          clarification register are now behind registration, and a registered company is a named
          organisation on the buyer's participant list.

          The design is explicit that this is a ceiling and not an accident — "Anonymity has a
          ceiling. It is set at the notice: enough to decide whether a tender is worth pursuing,
          and no further without saying who you are." So the paragraph below states the price
          before a supplier pays it, which is the only honest order to put it in.
        */}
        <div className="note">
          <b>You do not need an account to read this notice.</b> What it asks for, when bidding
          closes, the history of versions and every addendum that has amended it are served to
          anyone, with no account and no registration.
          <br />
          <b>The documents need a registered company.</b> The specification, the returnable
          templates and the clarification register are served to the companies participating in this
          tender. Registering is what joins you to it.
          <br />
          <b>What registering records, said before you do it.</b> Your company's name goes on this
          tender's participant list, which the buyer can see. That is the price of the documents and
          it is not reversible from this side: a buyer running an open tender is entitled to know
          who is pricing the work, and you are entitled to know that before you ask for the files
          rather than after.
          <br />
          <b>Read the addenda first.</b> They are on this page on purpose. An addendum is the only
          instrument that may change what is being asked, so if one has been issued, what you are
          reading above is not the whole requirement — and that is worth knowing before you spend
          anything, registering included.
        </div>
      </section>

      <div className="grid">
        <div className="col">
          {/*
            WHAT IS BEING ASKED FOR, FIRST, AND THAT ORDER IS THE WHOLE ARGUMENT OF THIS PANEL.

            Before 0032 every panel on this page explained the *gate* — what registering buys, what
            it records, where to go — and none of them said what the tender was for. The title did
            all of that work, and a title cannot: "Cold chain haulage" does not say refrigerated,
            does not say Rotterdam to Lyon, and does not say weekly. So a company was being asked to
            put its name on a buyer's participant list before it could tell whether the work was in
            its line, which is a decision nobody has the facts to make.

            The access model gives this field a row of its own with its own reason — "A supplier must
            be able to tell whether a tender is for them before spending anything" — and that is why
            it sits above the registration panel and above the version history rather than beside
            them. `test/publicTenderSurface.test.ts` asserts that order, not merely the presence of
            the field, because an edit that moved this below the roots would leave every string on
            the page intact and the page incoherent.

            RENDERED AS TEXT, AND `dangerouslySetInnerHTML` IS WHAT MUST NEVER APPEAR HERE. This is
            buyer-authored free text up to 4,000 characters, served to readers with no account, with
            no sanitiser anywhere in this repository and no redaction path once it is published.
            React escapes an interpolated string, so `{tender.description}` is safe exactly as
            written; the realistic way it stops being safe is somebody wanting Markdown or rich text
            in a buyer's scope and reaching for the escape hatch to get it. `pre-wrap` is here so
            that the paragraphs a buyer typed into a textarea survive without needing one.

            THE PANEL CARRIES THE REQUIREMENT AND NOTHING ELSE. It had a closing `.note` restating
            that the documents are gated and that the addenda should be read first; both are already
            said in the `desk-head` note above and the documents panel immediately below, so it was
            the third appearance of one clause in one page — in the panel whose whole argument is
            that every other panel here explains the gate and none of them said what the tender was
            for. If it needs a sentence of its own again, check the two places that already have it.

            No `tender.description &&`. The column is `NOT NULL` with
            `CHECK (length(btrim(description)) BETWEEN 1 AND 4000)` since 0028, so there is no empty
            case to branch on — and a truthiness test would silently hide the one field this page
            exists to carry if that constraint were ever relaxed.
          */}
          <div className="panel">
            <div className="head">
              What this tender asks for<span className="hint">as the buyer wrote it</span>
            </div>
            <div className="panel-body" style={{ whiteSpace: "pre-wrap" }}>
              {tender.description}
            </div>
          </div>

          <div className="panel">
            <div className="head">
              The documents
              <span className="hint">for the companies participating</span>
            </div>
            <div className="note">
              <b>This tender's pack is not served on this page.</b> The documents a bid is priced
              against — the specification, the conditions, the pricing schedule — and the
              clarification register are served inside the application to the companies registered
              on this tender.
            </div>
            <div className="note">
              <b>Registration is automatic.</b> There is no acceptance step and no waiting: a
              company that registers is a participant from that moment. The buyer does not decide
              who may register, deliberately — a buyer who could decline registrations on an open
              tender could exclude quietly, which is the thing open tendering exists to prevent.
              What a buyer does instead is screen before awarding, which is a decision on the
              record.
            </div>
            <div className="note">
              <b>What you need.</b> An account, and an organisation to act for — registration
              belongs to the company and not to the person, because the company is what bids and
              what is held to a bid.{" "}
              <Link className="linklike" href="/app">
                Sign in to the application
              </Link>{" "}
              and register this tender from there. Identity verification is not part of this: that
              is required to <i>bid</i> and not to read, which the design separates on purpose.
            </div>
            <div className="note">
              <b>Nothing on this page is withheld from you.</b> The version history and the addenda
              below are the same rows a registered participant reads. Everything the gate holds back
              is a document or an answer about one.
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
                addenda 1 to {addenda.length}" has a referent. These summaries are public while the
                documents are not, so that you can tell the requirement has moved before you decide
                whether to pursue it.
              </div>
            )}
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
              The root is published here rather than only to participants because it is already on
              chain, and because it is what makes this notice checkable: the version you were shown
              at the moment you registered is a fact you can keep.
            </div>
          </div>

          <div className="panel">
            <div className="head">
              If you were invited<span className="hint">you need not register</span>
            </div>
            <div className="note">
              A supplier the buyer invited is already a participant on this tender and reads its
              pack inside the application, not here. Registering is for a company that arrived at an
              open tender on its own.
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
