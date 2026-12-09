import { Header } from "@/components/site/Header";
import { readBidGate } from "@/lib/v2/bidGate";
import { hasSettlementHistory, readBuyerRecord } from "@/lib/v2/buyerRecord";
import { sessionTenant } from "@/lib/v2/tenant";
import { publicAddenda, publicPackVersions, publicTender } from "@sealedrfq/db/publicPack";
import { getRequest } from "@sealedrfq/db/workspace";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";
import { RegisterInterest } from "./RegisterInterest";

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
 * AND THE PAGE NOW CARRIES THE ACTION IT USED TO DESCRIBE, which is the one behaviour change in
 * this file since 0032 and the reason it reads the session at all. The panel below used to tell a
 * visitor, in bold, to "sign in to the application and register this tender from there". There was
 * no "from there": `registerInterest` and 0029 had no caller anywhere in `apps/web`, and a signed-in
 * supplier could not even see the tender — `visibleRequests` reads `requests` under
 * `requests_owner_or_invited`, and that term is false for them until the row registration writes
 * exists. So a world-readable page instructed an action the product could not perform, about the
 * plan's own subject. `./actions.ts` is that action and `./RegisterInterest.tsx` is the control.
 *
 * WHAT THE SESSION IS READ FOR, AND WHAT IT IS NOT. `viewerOf` decides which of four things this
 * panel says, and nothing else on the page changes with it: the notice, the versions and the addenda
 * are rendered from what the three sessionless accessors returned, to everyone, exactly as before.
 * Three of the four states need the control hidden rather than refused — a buyer looking at its own
 * tender (the policy refuses the row and `registerInterest` says so in its own words, which are the
 * wrong words to put in front of a button), a company already participating, and a reader with no
 * session, who gets the same button with a different label. `getRequest` is how the first two are
 * told apart, and it reads nothing the gate withholds: it is the buyer's and the participant's own
 * view of a request row under `requests_owner_or_invited`, and this file renders none of it. It is
 * not an entitlement test either — `registerInterest` and 0029/0030 decide whether the row may be
 * written, and nothing here repeats any of their four terms.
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
 * Where this reader stands in relation to this tender, which decides what the documents panel says
 * and nothing else on the page.
 *
 * Four states and they are not variations of one: `stranger` has no session and is offered the
 * button with a sign-in label; `newcomer` is signed in for an organisation that has no part in this
 * tender, which is the one state the button is for; `participant` already has the row and needs the
 * application rather than a button; `buyer` owns the tender, and the control must not be shown to
 * them at all — the policy refuses their row twice over (0029's `NOT app.owns_request` and 0030's
 * `source = 'buyer'`), so a button there would be one whose only outcome is a refusal.
 *
 * THE SESSION READ IS WRAPPED, FOR THE REASON THE DOWNLOAD ROUTE'S `resolveSession` IS WRAPPED.
 * `proxy.ts`'s keyless branch serves every public route without running `clerkMiddleware`, on the
 * promise that "a clone with no Clerk keys still serves everything that does not need an account",
 * and Clerk's `auth()` raises when it cannot tell that `clerkMiddleware` ran. Unwrapped, this would
 * turn the public notice — the page that promise is most about — into a 500 on such a clone.
 * Degrading to `stranger` grants nothing: that state has no session to act with and writes no row.
 *
 * AND THE ROW IS THE DISCRIMINATOR RATHER THAN A RULE OF ITS OWN. `requests_owner_or_invited`
 * admits the owning organisation and a participant and nobody else, so `null` from `getRequest` is
 * "signed in, no part in this tender". The `org_id` comparison tells the two non-null cases apart,
 * and it is the session's own organisation on both sides, never the url's.
 *
 * DO NOT OPEN THIS FUNCTION'S BODY WITH A BLOCK COMMENT, AND THIS IS A WARNING EARNED THE HARD WAY.
 * `test/publicTenderSurface.test.ts` strips JSX comments with a pattern that reads "a brace, then a
 * block comment, then a brace", and a `{` opening a function body followed immediately by one is
 * indistinguishable from that: the non-greedy match runs on to the next JSX comment's closing brace
 * anywhere later in the file and deletes everything in between, so the source those assertions read
 * silently loses whole functions. It failed one assertion rather than all of them, which is the
 * worst way for it to fail. Keep the prose up here and use line comments inside.
 */
type Viewer = "stranger" | "newcomer" | "participant" | "buyer";

async function viewerOf(requestId: string): Promise<Viewer> {
  let tenant: Awaited<ReturnType<typeof sessionTenant>>;
  try {
    tenant = await sessionTenant();
  } catch (e) {
    console.error("public notice: no session could be resolved, serving it as a stranger", e);
    return "stranger";
  }
  if (tenant === null) return "stranger";

  // The request row as this organisation may see it; the note above says why `null` is enough.
  const row = await getRequest(tenant.userId, tenant.orgId, requestId);
  if (row === null) return "newcomer";
  return row.org_id === tenant.orgId ? "buyer" : "participant";
}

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
  const [tender, versions, addenda, viewer] = await Promise.all([
    tenderOnce(requestId),
    publicPackVersions(requestId),
    publicAddenda(requestId),
    /*
     * The fourth read, and it is about the reader rather than about the tender. It is issued with
     * the other three for the same reason they are issued before the tender is known to exist: it
     * must cost the same on a miss as on a hit, or the four indistinguishable absent states stop
     * being indistinguishable in the one dimension a caller can measure.
     */
    viewerOf(requestId),
  ]);
  if (!tender) notFound();

  /*
   * THE BUYER'S OWN RECORD, READ AFTER THE TENDER IS KNOWN TO EXIST AND NOT BEFORE. Every other read
   * on this page is issued ahead of that check so that the four indistinguishable absent states cost
   * the same work; this one is different and must not join them. It reaches a registry and the agent,
   * so issuing it for a uuid nothing matches would make a miss measurably more expensive than a hit
   * — the exact signal the ordering above exists to deny — and it would also send a stranger's
   * guessed uuid out to two services.
   *
   * It is the half of a track record no incumbent registry has: whether this buyer accepts
   * milestones or lets the clock pay. Null for a tender not yet on chain, one on another network, a
   * registry that would not answer or an agent that is down — the notice is about the tender and the
   * record is an extra, so its absence shows nothing rather than an error.
   */
  /*
   * AND WHETHER A BID NEEDS A PROOF BEFORE IT WILL BE ACCEPTED, read for the same reason and with
   * the same timing as the record above: after the tender is known to exist, so a guessed uuid
   * costs no more than a real one.
   *
   * Issued beside the record rather than inside it. The record needs the agent and this does not,
   * and an agent that is down must not be able to take the bidding instructions off the page.
   */
  const [buyer, gate] = await Promise.all([readBuyerRecord(requestId), readBidGate(requestId)]);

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
          tender's participant list, which the buyer can see. That is the price of the documents, and
          nothing here takes it back: there is no withdraw control on this page and none in the
          application. A buyer running an open tender is entitled to know who is pricing the work,
          and you are entitled to know that before you ask for the files rather than after.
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

          {/*
            THE STEPS, ON A TENDER WHOSE CONTRACT WILL REFUSE A BID WITHOUT THEM.

            WHAT WAS WRONG. This page carried the consequence and never the instructions. On the
            gated tender the buyer's own scope text says the contract "refuses a commit from an
            address holding no current qualification" — which is true, and leaves a supplier knowing
            only that they will be turned away. The word `qualify` did not appear on this page at
            all, so there was nothing to follow: a reader learned the outcome of a process nobody
            had described to them. A form that validates on submit and labels none of its fields
            fails in the same way.

            WHY THE ORDER IS NUMBERED AND NOT A PROSE PARAGRAPH. Two of these steps are
            irreversible and one of them depends on the other. A qualification binds to the address
            it was proved with and nothing — not revocation, not the operator — can move it, and the
            nullifier spends the company's single seat on that tender. Prove from the wrong wallet
            and the seat is gone, so "register the address first" is not advice about tidiness, it
            is the difference between bidding and not.

            IT IS READ OFF THE REGISTRY, NOT OFF THE SCOPE TEXT. `lib/v2/bidGate.ts` says why at
            length: prose a buyer typed and `requiresQualification` on the contract can disagree,
            and this panel is only allowed to be as true as the contract. Absent when the gate
            cannot be read, which understates rather than misleads.
          */}
          {gate?.gated && (
            <div className="panel">
              <div className="head">
                Before you can bid on this tender
                <span className="hint">the contract checks this, not us</span>
              </div>
              <div className="note">
                <b>This tender is gated.</b> The buyer has required that bidders prove their
                eligibility on Concordium first, so the registry refuses a sealed bid from an
                address holding no current qualification for tender № {gate.rfqId.toString()}. It
                reverts with <code>NotQualified</code>, on chain, before the bid exists. Reading
                this notice needs none of it.
              </div>
              <div className="panel-body">
                <ol className="bid-steps">
                  <li>
                    <b>Sign in, with the bidding company as your active organisation.</b> The seat a
                    proof earns belongs to the company, not to the person who signed — and which
                    company is read from your session rather than from anything typed on a form.
                  </li>
                  <li>
                    <b>Register the wallet you will bid from, under Wallets &amp; signers.</b> Do
                    this before the next step, not after. A proof binds to one address permanently,
                    and a seat taken by a mistyped address can never be freed.
                  </li>
                  <li>
                    <b>
                      Prove on Concordium at{" "}
                      <Link className="linklike" href="/qualify">
                        /qualify
                      </Link>
                      .
                    </b>{" "}
                    Connect a Concordium wallet and answer the statement with a zero-knowledge
                    proof. It discloses that the buyer&rsquo;s rule is met and nothing else — not
                    your name, not your date of birth, not which country. One seat per company,
                    however many wallets its people hold, and whoever proves first takes it.
                  </li>
                  <li>
                    <b>Commit your sealed bid before bidding closes.</b> A qualification lasts 24
                    hours on this deployment and is checked again at the award, so refresh it if you
                    are bidding across a longer window. A proof that has lapsed by then loses the
                    tender and keeps the deposit.
                  </li>
                </ol>
              </div>
              <div className="note">
                What this does and does not establish — including the four things it is not evidence
                of — is set out in{" "}
                <Link className="linklike" href="/docs/proving-who-may-bid">
                  Proving who may bid
                </Link>
                .
              </div>
            </div>
          )}

          {/*
            THE BUYER'S OWN RECORD, ON THE PAGE A SUPPLIER READS BEFORE DECIDING TO BID.
            
            This is the trust signal the research found no incumbent registry provides, and the
            reason none can is structural: a registry that is not in the payment path cannot observe
            payment behaviour. This system holds the money.
            
            COUNTS WITH THEIR DENOMINATOR, NEVER A RATE WITHOUT ONE, AND NEVER A BADGE. A settlement
            record exists only for an awarded tender that reached a milestone, and no tender here has
            completed end to end — so every payment figure is legitimately zero, and a reader shown
            "accepted: 0" has to be able to see that the denominator is 0 too rather than reading it
            as a buyer who refuses to pay. Same discipline as refusing to compute a score, applied to
            the reader instead of the formula.
            
            THE TWO ACCEPTANCE PATHS ARE SIDE BY SIDE AND NEVER ADDED UP. `autoRelease` is
            permissionless and the clock pays the supplier on the buyer's silence, so one combined
            figure would rank a buyer who never reads their mail alongside one who inspects and
            accepts the same day.
          */}
          {buyer && (
            <div className="panel">
              <div className="head">
                This buyer's record
                <span className="hint">counted from the chain, not from us</span>
              </div>
              <div className="kv">
                <span>Tenders posted</span>
                <b className="num">{buyer.posted}</b>
              </div>
              <div className="kv">
                <span>Awarded</span>
                <b className="num">
                  {buyer.record.asBuyer.rfqsAwarded} of {buyer.posted}
                </b>
              </div>
              <div className="kv">
                <span>Bids came in and nothing was awarded</span>
                <b className="num">{buyer.record.asBuyer.rfqsClosedWithoutAward}</b>
              </div>
              <div className="kv">
                <span>Posted and nobody bid</span>
                <b className="num">{buyer.record.asBuyer.rfqsNobodyBidOn}</b>
              </div>
              {hasSettlementHistory(buyer.record) ? (
                <>
                  <div className="kv">
                    <span>Milestones they accepted themselves</span>
                    <b className="num">
                      {buyer.record.asBuyer.milestonesAcceptedOnTime}
                      {buyer.record.asBuyer.acceptedLatency.medianHours !== null && (
                        <span className="hint">
                          {" "}
                          · median {buyer.record.asBuyer.acceptedLatency.medianHours}h after delivery
                          (n={buyer.record.asBuyer.acceptedLatency.n})
                        </span>
                      )}
                    </b>
                  </div>
                  <div className="kv">
                    <span>Milestones the clock paid on their silence</span>
                    <b className="num">
                      {buyer.record.asBuyer.milestonesLeftToAutoRelease}
                      {buyer.record.asBuyer.autoReleasedLatency.medianHours !== null && (
                        <span className="hint">
                          {" "}
                          · median {buyer.record.asBuyer.autoReleasedLatency.medianHours}h after
                          delivery (n={buyer.record.asBuyer.autoReleasedLatency.n})
                        </span>
                      )}
                    </b>
                  </div>
                  <div className="kv">
                    <span>Deliveries they acknowledged · never acknowledged</span>
                    <b className="num">
                      {buyer.record.asBuyer.receiptsConfirmed} ·{" "}
                      {buyer.record.asBuyer.receiptsNeverConfirmed}
                    </b>
                  </div>
                  <div className="kv">
                    <span>Rejections the supplier challenged · let stand</span>
                    <b className="num">
                      {buyer.record.asBuyer.rejectionsDisputed} ·{" "}
                      {buyer.record.asBuyer.rejectionsUnchallenged}
                    </b>
                  </div>
                  {buyer.record.asBuyer.deliveryExtensionsGranted > 0 && (
                    <div className="kv">
                      <span>Times they gave a supplier more time</span>
                      <b className="num">{buyer.record.asBuyer.deliveryExtensionsGranted}</b>
                    </div>
                  )}
                </>
              ) : (
                <div className="note">
                  <b>No payment history yet.</b> This buyer has not had a milestone delivered to
                  them, so there is nothing to say about whether they accept work or leave the clock
                  to pay it — not a clean record, an empty one. The denominator is zero and that is
                  the honest reading.
                </div>
              )}
              <div className="note">
                Every figure here is a count of events on a public chain, keyed to{" "}
                <span className="mono">{buyer.buyer}</span>, and you can recompute all of them
                yourself without trusting this page. There is deliberately no score: a single number
                would be the one claim on this site nobody could check.
                <br />
                <br />
                The two acceptance rows are kept apart on purpose. Releasing a payment is
                permissionless once the inspection window has run, so a supplier can be paid without
                the buyer doing anything at all — which means "they paid" and "they answered" are
                different facts, and adding them together would hide the one you are reading this
                for.
              </div>
            </div>
          )}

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
            {/*
              WHAT THIS PARAGRAPH MAY AND MAY NOT CLAIM, because its first version claimed more than
              the system enforces and said so to both parties.

              True and enforced: there is no acceptance step, no pending state and nothing a buyer
              can press to refuse a registration. `registerInterest` writes the row on the
              supplier's own connection under 0029's policy, and no surface anywhere in this product
              offers a buyer a way to decline or remove one.

              NOT enforced, and the reason this no longer says "you cannot decline it":
              `invitations_buyer_revoke` (0004) is `app.owns_request(request_id)` with no term about
              what kind of row, so the buying organisation's own connection may DELETE a
              self-registered participant — the provenance 0029 added so the record shows who turned
              up is the thing such a delete destroys, and `request_invitations` has no audit trail.
              Nothing in the application does it and no action calls a revoke, so it is raw SQL
              today; that is a reachability fact and not a guarantee, and a page is not entitled to
              describe a policy's silence as a promise. Whether a buyer may withdraw a published
              public record without an instrument is one question with three faces — this row, the
              notice's own text, and `invite_only` — and it wants one answer rather than three.
            */}
            <div className="note">
              <b>Registration is automatic.</b> There is no acceptance step and no waiting: a
              company that registers is a participant from that moment, and there is nothing in this
              application a buyer can use to refuse one. That is deliberate — a buyer who could
              decline registrations on an open tender could exclude quietly, which is the thing open
              tendering exists to prevent. What a buyer does instead is screen before awarding,
              which is a decision on the record.
            </div>
            {viewer === "buyer" ? (
              <div className="note">
                <b>This is your own tender.</b> A buying organisation is not a participant on the
                tender it is running, so there is nothing here to register for: its pack, its
                clarification register and its participant list are in its own workspace.
              </div>
            ) : viewer === "participant" ? (
              <div className="note">
                <b>Your company is already a participant on this tender.</b> The documents and the
                clarification register are served to it in{" "}
                <Link className="linklike" href="/app">
                  the application
                </Link>
                , not on this page, and there is nothing further to register.
              </div>
            ) : (
              <div className="note">
                <b>What you need.</b> An account, and an organisation to act for — registration
                belongs to the company and not to the person, because the company is what bids and
                what is held to a bid. Identity verification is not part of this: that is required
                to <i>bid</i> and not to read, which the design separates on purpose.
                <div className="field full" style={{ marginTop: 12 }}>
                  <RegisterInterest requestId={tender.id} signedIn={viewer === "newcomer"} />
                </div>
              </div>
            )}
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
