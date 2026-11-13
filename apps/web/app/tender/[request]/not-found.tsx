import { Header } from "@/components/site/Header";
import Link from "next/link";

/**
 * One answer for four states, which is the whole purpose of this file.
 *
 * `publicTender` returns `null` for a request id that is not a uuid, for a well-formed uuid that
 * matches nothing, for a tender that exists and is advertised to invitees only, and for a tender
 * that exists and whose pack has not been published. The page cannot tell them apart and neither
 * may this: a buyer assembling a pack for a contract it has not announced has a commercial interest
 * in nobody knowing it exists, and "that tender exists but is not published yet" tells them — as
 * does "that tender exists but you were not invited", which additionally tells a competitor that it
 * was left off a list.
 *
 * So the wording below is written to be *true of all four* and to name none of them. It says what
 * is and is not at this address, in the one form of words that holds whichever state produced it.
 *
 * It is a page and not an error, because for a stranger following a link from a notice, a mailing
 * list or a colleague, this is an ordinary outcome and not a fault. The status is still 404 — Next
 * serves a `not-found` boundary with that status — because a 404 is what "nothing is published at
 * this address" means in HTTP, and because any *other* status on any one of the four states would be
 * the distinction this page exists to refuse.
 */
export default function NotFound() {
  return (
    <div className="shell">
      <Header />
      <section className="desk-head">
        <h2 className="section-title">No tender is published at this address</h2>
        <p className="desk-head-sub">
          This page serves tenders that are advertised openly and whose document pack has been
          published. There is nothing of that kind here.
        </p>
      </section>
      <div className="grid">
        <div className="col">
          <div className="panel">
            <div className="head">
              What this does and does not tell you<span className="hint">read it literally</span>
            </div>
            <div className="note">
              It tells you that no openly advertised, published pack is served at this address. It
              tells you <b>nothing else</b> — and that is deliberate rather than unhelpful. This
              page is identical whether the address is mistyped, whether it names nothing at all, or
              whether it names a tender that is not being advertised to the public. A buyer
              preparing a tender it has not announced is entitled to have nobody learn that it
              exists, and a page that distinguished these cases would be the disclosure.
            </div>
            <div className="note">
              So: if you were sent a link, check it against what you were sent. If you were invited
              to bid for a tender, sign in — an invited bidder reads its pack inside the
              application, not here. If you are looking for a tender you believe is public, ask the
              buyer for the address, because nothing on this side can confirm or deny one.
            </div>
            <div className="note">
              <Link className="linklike" href="/">
                Back to the front page
              </Link>{" "}
              ·{" "}
              <Link className="linklike" href="/app">
                Sign in to the application
              </Link>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
