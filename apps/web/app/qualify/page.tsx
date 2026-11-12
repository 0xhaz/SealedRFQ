import Link from "next/link";
import { Header } from "@/components/site/Header";
import { ProveQualification } from "@/components/site/ProveQualification";
import { QUALIFICATION_DESCRIPTION, tenderFrom } from "@/lib/v2/qualification";

export const dynamic = "force-dynamic";

/**
 * The qualification proof, on a page of its own.
 *
 * It was the standalone twin of the gate on the V1 bid page; that page is gone, so this is now the
 * only way to make the proof. Public, because proving your own wallet's attributes needs no account
 * and the public evidence page links here.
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
                Binding the proof to a tender is what stops it being replayed against another one,
                and it is why one credential can qualify one wallet per tender and no more.
              </div>
            </div>
          ) : (
            <ProveQualification tenderId={tenderId} />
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
