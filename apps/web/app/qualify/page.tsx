import Link from "next/link";
import { Header } from "@/components/site/Header";
import { ProveQualification } from "@/components/site/ProveQualification";
import {
  QUALIFICATION_DESCRIPTION,
  SEAT_BELONGS_TO_COMPANY,
  proveAvailability,
  tenderFrom,
} from "@/lib/v2/qualification";
import { optionalTenant } from "@/lib/v2/tenant";

export const dynamic = "force-dynamic";

/**
 * The qualification proof, on a page of its own.
 *
 * It was the standalone twin of the gate on the V1 bid page; that page is gone, so this is now the
 * only way to make the proof.
 *
 * PUBLIC TO READ, GATED TO ACT, and the two halves have different reasons. The page is public
 * because its *disclosures* are: it carries `QUALIFICATION_DESCRIPTION` and what a verified
 * identity does not establish — not evidence of trading, solvency or authority to contract — which
 * spec 1 requires wherever the policy is shown, and the public evidence page links here. Hiding
 * that behind sign-in removes public transparency and buys nothing.
 *
 * The act is gated because the organisation has to come from the session. A qualification is now
 * recorded against the organisation, so one company holds one bidding seat per tender; if the
 * company could be named by whoever is asking, a competitor could claim another company's seat
 * against an address they control. That is the security property of the whole change, and it is
 * why the earlier justification here — "proving your own wallet's attributes needs no account" —
 * is no longer true: the proof is no longer only about the wallet.
 *
 * The refusal is the verify route's; this is an explanation in front of it, in its own words, and
 * it names the next step rather than reading as an error. A supplier arrives here straight from a
 * public notice, where "register your company" is a step they have not taken yet.
 *
 * The tender comes from the query string, and used to be the literal `1`. Since this is the only
 * qualification surface, that meant a supplier could qualify for RFQ 1 and for nothing else —
 * while the publish form gates every tender by default and `requireConcordium` cannot be undone.
 * Publishing with the defaults therefore produced a tender nobody could ever bid on.
 *
 * A query parameter rather than a path segment because `proxy.ts` lists `/qualify` exactly; a
 * segment would need that matcher widened, and the public routes are not a list to edit casually.
 */
export default async function QualifyPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const tenderId = tenderFrom((await searchParams).tender);
  // `optionalTenant` rather than `sessionTenant`, for all three of its differences: it says which
  // kind of nothing a missing tenant is — sign in, register a company, or a read that failed — and
  // it does not raise on a clone with no Clerk keys, which `proxy.ts` promises still serves every
  // public page. Every unavailable state grants nothing: the disclosures render, the button does
  // not, and nothing is recorded by a page that only reads.
  const { tenant, signedIn, readable } = await optionalTenant();
  const gate = proveAvailability({ signedIn, organisation: tenant !== null, readable });
  return (
    <div className="shell">
      <Header />
      <section className="desk-head">
        <h2 className="section-title">Qualify to bid</h2>
        <p className="desk-head-sub">
          Some tenders are open only to suppliers who can prove where they are established. The
          proof is made by your wallet and checked by us; the attributes behind it never leave your
          device.
        </p>
      </section>
      <div className="grid">
        <div className="col">
          {tenderId === null ? (
            <div className="panel">
              <div className="head">
                Which tender?<span className="hint">no tender named</span>
              </div>
              <div className="note">
                A proof is bound to one tender, so this page needs to know which. Open it from the
                tender you were invited to, or add the RFQ number to the address —{" "}
                <span className="mono-sm">/qualify?tender=3</span>.
              </div>
              <div className="note">
                Binding the proof to a tender is what stops it being replayed against another one.
                It is also the unit the seat is counted in: {SEAT_BELONGS_TO_COMPANY}
              </div>
            </div>
          ) : gate.can ? (
            <ProveQualification tenderId={tenderId} />
          ) : (
            <div className="panel">
              <div className="head">
                Prove you may bid
                <span className="hint">
                  {gate.because === "unreadable"
                    ? "not available just now"
                    : gate.because === "signed-out"
                      ? "needs an account"
                      : "needs a company"}
                </span>
              </div>
              <div className="note">{gate.say}</div>
              {/*
                No link on the unreadable branch, deliberately: there is no step the reader can
                take, and offering one would turn our outage into their errand.
              */}
              {gate.because !== "unreadable" && (
                <div className="note">
                  {gate.because === "signed-out" ? (
                    <Link href="/sign-in">Sign in to continue →</Link>
                  ) : (
                    <Link href="/app/choose-organization">Register or choose your company →</Link>
                  )}
                </div>
              )}
              <div className="note">
                A qualification is recorded against the company, so one company holds one bidding
                seat on a tender however many wallets its people hold. That only works while the
                company is read from your session: a company named by whoever is asking would let a
                competitor claim your seat against an address they control.
              </div>
            </div>
          )}
        </div>
        <div className="right">
          <div className="panel">
            <div className="head">
              How the check works<span className="hint">challenge → proof → check</span>
            </div>
            <div className="note">
              <b>1. We issue a challenge.</b> Thirty-two random bytes, good for five minutes and
              usable once. It is ours rather than yours because a proof answering a challenge you
              chose would show only that you hold a credential, not that you are here now.
            </div>
            <div className="note">
              <b>2. Your wallet proves the statement.</b> {QUALIFICATION_DESCRIPTION}
            </div>
            <div className="note">
              <b>3. We check it against the chain.</b> The proof has to verify, every credential
              behind it has to be Active rather than revoked, and the statement proved has to be
              the statement we asked for — a proof of something easier is not an answer.
            </div>
            <div className="note">
              <b>4. The challenge is spent.</b> The proof is bound to it cryptographically, so it
              cannot be replayed under a different challenge, and the challenge itself works once,
              so it cannot be replayed under the same one.
            </div>
            {/*
              Said on the public half of the page, because it changes what the act is rather than
              how it works: whoever is deciding whether to prove is deciding on behalf of a company,
              and a colleague may have decided already.
            */}
            <div className="note">
              <b>5. The seat is the company's, and it stays where it lands.</b>{" "}
              {SEAT_BELONGS_TO_COMPANY} If a colleague has already proved for this tender, the seat
              is held by their wallet and cannot be moved to another address — by them, by you, or
              by us — so bid it from the wallet that holds it. The address a seat is claimed for has
              to be a wallet somebody at the company has linked — yours or a colleague's, which
              counts the same — and that is what stops a mistyped address taking a seat nobody can
              free.
            </div>
          </div>

          {/*
            Whoever is deciding whether to hand over a proof is entitled to know what is on the
            other side of it. The evidence page is where that is checkable rather than claimed, so
            it is linked from the screen that asks, not only from the header.
          */}
          <div className="panel">
            <div className="head">
              Who is asking<span className="hint">checkable, not claimed</span>
            </div>
            <div className="note">
              The agent behind this request is registered on Concordium and the key it signs with is
              the one the Arc contracts accept decisions from.{" "}
              <Link href="/evidence">See both claims checked against the chains →</Link>
            </div>
          </div>
        </div>
      </div>

      <nav className="page-nav">
        <Link className="btn-nav" href="/evidence">
          ← The evidence behind this
        </Link>
        <Link className="btn-nav ghost" href="/app">
          Open the app
        </Link>
      </nav>
    </div>
  );
}
