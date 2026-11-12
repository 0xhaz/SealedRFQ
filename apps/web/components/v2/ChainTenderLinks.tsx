import { chainLabel, describeGate, tenderExplorer } from "@/lib/v2/publishLinks";
import type { ChainTender } from "@sealedrfq/db/chainTenders";

/**
 * The on-chain tender a request became, where a link was recorded, and nothing where none was.
 *
 * A server component on purpose: these ids are bigints and they stay bigints, so there is no hop
 * through a JSON number on the way to the screen. Two distinct uint256 ids collapse onto the same
 * double, and this panel's whole job is to name one tender exactly.
 *
 * More than one link is not an error. A request republished to a second registry has two, and both
 * are shown rather than one being picked — `chainTendersForRequest` returns them in the order they
 * were recorded for the same reason.
 */
const short = (s: string) => `${s.slice(0, 10)}…${s.slice(-6)}`;

export function ChainTenderLinks({
  links,
  /** What to say when nothing is recorded, which differs between the two surfaces. */
  emptyNote,
}: {
  links: ChainTender[];
  emptyNote: string;
}) {
  if (links.length === 0) {
    return (
      <div className="panel">
        <div className="head">
          On-chain tender<span className="hint">none recorded</span>
        </div>
        <div className="note">{emptyNote}</div>
      </div>
    );
  }

  return (
    <div className="panel">
      <div className="head">
        On-chain tender
        <span className="hint">
          {links.length === 1 ? "one recorded" : `${links.length} recorded`}
        </span>
      </div>
      {links.map((link) => {
        const explorer = tenderExplorer(link);
        return (
          <div key={link.id}>
            <div className="kv">
              <span>
                RFQ number <span className="hint">· {chainLabel(link)}</span>
              </span>
              <b className="mono">{link.rfqId.toString()}</b>
            </div>
            <div className="kv">
              <span>Registry</span>
              <b className="mono">
                {explorer ? (
                  <a href={explorer.addressUrl(link.registry)} target="_blank" rel="noreferrer">
                    {short(link.registry)} ↗
                  </a>
                ) : (
                  short(link.registry)
                )}
              </b>
            </div>
            <div className="kv">
              <span>Published in</span>
              <b className="mono">
                {explorer ? (
                  <a href={explorer.txUrl(link.txHash)} target="_blank" rel="noreferrer">
                    {short(link.txHash)} ↗
                  </a>
                ) : (
                  short(link.txHash)
                )}
              </b>
            </div>
            <div className="kv">
              <span>Recorded</span>
              <b>{link.recordedAt.toISOString().slice(0, 19).replace("T", " ")}Z</b>
            </div>
            <div className="note">{describeGate(link)}</div>
            {!explorer && (
              <div className="note warn">
                This link was recorded against {chainLabel(link)}, which this build has no explorer
                for, so the hash is shown as text. It would not resolve on another chain's explorer
                and is not linked to one.
              </div>
            )}
          </div>
        );
      })}
      <div className="note">
        Recorded when the tender was published, from the RFQ number in that transaction's own
        receipt — not from a counter read afterwards, which two buyers posting in the same block
        would make wrong. It is not derived from titles or amounts, and this workspace cannot edit or
        delete it.
      </div>
    </div>
  );
}
