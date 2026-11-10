import { arcAddressUrl, arcLabel } from "@/lib/v2/auditEvidence";
import { namesFor } from "@/lib/v2/memberNames";
import { requireOrgAdmin } from "@/lib/v2/tenant";
import { listMemberWallets, listSigners, type SignerRow } from "@sealedrfq/db/signers";
import { LinkWalletForm, NominateForm, RevokeSignerButton, UnlinkButton } from "./WalletControls";

export const dynamic = "force-dynamic";

const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;
const day = (iso: string) => new Date(iso).toISOString().slice(0, 10);

/** One word for what a nomination is worth right now. A revoked wallet link silently ends it. */
function signerState(s: SignerRow, now: Date): "active" | "revoked" | "expired" | "wallet unlinked" {
  if (s.revoked_at) return "revoked";
  if (s.link_revoked_at) return "wallet unlinked";
  if (s.expires_at && new Date(s.expires_at) <= now) return "expired";
  return "active";
}

export default async function Page({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  const { userId, orgId } = await requireOrgAdmin(org);
  const [wallets, signers] = await Promise.all([
    listMemberWallets(userId, orgId),
    listSigners(userId, orgId),
  ]);
  const names = await namesFor([...wallets.map((w) => w.clerk_user_id), ...signers.map((s) => s.nominated_by_clerk_id)]);
  const now = new Date();
  const label = (clerkId: string | null) => (clerkId ? (names.get(clerkId) ?? clerkId) : "unknown");

  return (
    <>
      <section className="desk-head">
        <h2 className="section-title">Wallets &amp; signers</h2>
        <p className="desk-head-sub">
          A <b>wallet link</b> says a person proved they control an address. A <b>signer nomination</b>{" "}
          says this organisation will let that wallet sign, for a kind of action and a range of amounts.
          They are separate: linking a wallet gives it no authority.
        </p>
        <p className="desk-head-sub">
          A nomination is a record this application reads. No contract consults it, so it does not stop
          anyone from transacting on {arcLabel}; it says who the organisation has said may.
        </p>
      </section>

      <div className="grid">
        <div className="col">
          <div className="panel">
            <div className="head">
              Nominated signers <span className="hint">{signers.length === 0 ? "none" : `${signers.length} recorded`}</span>
            </div>
            {signers.length === 0 ? (
              <div className="note">No signer is nominated. Nobody is recorded as authorised to sign for this organisation.</div>
            ) : (
              <table className="ledger">
                <thead>
                  <tr>
                    <th>State</th>
                    <th>Wallet</th>
                    <th>May sign</th>
                    <th>Band</th>
                    <th>Nominated by</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {signers.map((s) => {
                    const state = signerState(s, now);
                    return (
                      <tr className="row" key={s.id}>
                        <td data-label="State">
                          <span className={`badge ${state === "active" ? "p-awarded" : "p-none"}`}>{state}</span>
                        </td>
                        <td className="mono-sm" data-label="Wallet">
                          <a href={arcAddressUrl(s.address)} target="_blank" rel="noreferrer" title={s.address}>
                            {short(s.address)}
                          </a>{" "}
                          {s.account_type === "contract" ? "(contract)" : ""}
                        </td>
                        <td data-label="May sign">{s.approval_scope === "award" ? "awards" : "payments"}</td>
                        <td className="mono-sm" data-label="Band">
                          {s.min_amount} to {s.max_amount} {s.currency}
                        </td>
                        <td data-label="Nominated by">
                          {label(s.nominated_by_clerk_id)}
                          <span className="hint"> {day(s.created_at)}</span>
                        </td>
                        <td data-label="">{state === "active" && <RevokeSignerButton signerId={s.id} />}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            <div className="note">
              Changing a band is a revoke and a new nomination, so what a signer was once allowed to do
              stays on record. Revocation cannot be undone. Two signers with overlapping bands means
              either may sign.
            </div>
          </div>

          <div className="panel">
            <div className="head">
              Linked wallets <span className="hint">members of this organisation</span>
            </div>
            {wallets.length === 0 ? (
              <div className="note">No member has linked a wallet.</div>
            ) : (
              <table className="ledger">
                <thead>
                  <tr>
                    <th>Wallet</th>
                    <th>Type</th>
                    <th>Linked by</th>
                    <th>Verified</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {wallets.map((w) => (
                    <tr className="row" key={w.id}>
                      <td className="mono-sm" data-label="Wallet">
                        <a href={arcAddressUrl(w.address)} target="_blank" rel="noreferrer" title={w.address}>
                          {short(w.address)}
                        </a>
                      </td>
                      <td data-label="Type">{w.account_type === "contract" ? "Safe or contract account" : "Ordinary account"}</td>
                      <td data-label="Linked by">{label(w.clerk_user_id)}</td>
                      <td className="mono-sm" data-label="Verified" title="When the signature was checked, not a live check">
                        {day(w.verified_at)}
                      </td>
                      <td data-label="">{w.user_id === userId && <UnlinkButton linkId={w.id} />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="note">
              &ldquo;Verified&rdquo; is the day the signature was checked, once. A contract account&rsquo;s
              owners can change afterwards, and nothing re-checks it. Only a wallet&rsquo;s owner can unlink
              it; to withdraw authority from someone else&rsquo;s wallet, revoke its nomination.
            </div>
          </div>

          <div className="panel">
            <div className="head">Which wallet acted on each on-chain event</div>
            <div className="note warn">
              Not shown. This needs an index of on-chain events by sender, and this application does not
              keep one: scanning the chain for it on demand takes minutes. Each wallet above links to its
              address on the {arcLabel} explorer, where its transactions are listed. Nothing on this
              page attributes an event to a wallet.
            </div>
          </div>
        </div>

        <div className="right">
          <LinkWalletForm />
          <NominateForm
            wallets={wallets.map((w) => ({
              id: w.id,
              label: `${short(w.address)}, ${label(w.clerk_user_id)}`,
            }))}
          />
          <div className="panel">
            <div className="head">What is and is not checked</div>
            <div className="note">
              Linking: checked, by signature, against a challenge this server issued. EVM wallets only;
              Concordium accounts are not linked here. A Safe must have its signature approved before the
              link will verify. Nominating: only an administrator can, only for a live wallet linked by
              a member, and the band must be well-formed. Not checked: that a signer ever acts within its
              band, or that the chain agrees.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
