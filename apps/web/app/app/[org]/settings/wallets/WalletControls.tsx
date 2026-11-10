"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useAccount, useConnect, useSignMessage } from "wagmi";
import {
  type WalletResult,
  linkWalletAction,
  nominateSignerAction,
  requestLinkChallengeAction,
  revokeSignerAction,
  unlinkWalletAction,
} from "./actions";

function useRun() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<WalletResult | null>(null);
  async function run(fn: () => Promise<WalletResult>) {
    setBusy(true);
    setResult(null);
    const r = await fn();
    setBusy(false);
    setResult(r);
    if (r.ok) router.refresh();
  }
  return { busy, result, run, setResult };
}

function Outcome({ result }: { result: WalletResult | null }) {
  if (!result) return null;
  if (result.ok) return result.note ? <div className="full note">{result.note}</div> : null;
  return (
    <div className="full note warn" role="alert">
      {result.error}
    </div>
  );
}

/**
 * Link the connected wallet: ask the server what to sign, sign exactly that, send it back.
 *
 * Nothing here decides the text or judges the signature. A Safe's signature may only exist once
 * its owners have approved it, so the wallet can return before it is checkable; the server then
 * reports "not linked" and says why, and nothing is shown as verified in the meantime.
 */
export function LinkWalletForm() {
  const { address, isConnected } = useAccount();
  const { connect, connectors } = useConnect();
  const { signMessageAsync } = useSignMessage();
  const { busy, result, run, setResult } = useRun();

  async function link() {
    if (!address) return;
    await run(async () => {
      const c = await requestLinkChallengeAction(address);
      if (!c.ok) return c;
      let signature: string;
      try {
        signature = await signMessageAsync({ message: c.message });
      } catch {
        return { ok: false, error: "The wallet did not sign, so nothing was linked." };
      }
      return linkWalletAction(address, c.nonce, signature);
    });
  }

  return (
    <div className="panel">
      <div className="head">Link a wallet</div>
      <div className="form" style={{ padding: "0 20px 18px" }}>
        <div className="note full">
          The server issues a single-use challenge naming this address, this chain, you and this
          organisation. The wallet signs it, and the server checks the signature before anything is
          stored: by ECDSA recovery for an ordinary account, by asking the contract (EIP-1271) for a
          Safe. If the chain cannot be reached the link is refused, not assumed.
        </div>
        {!isConnected ? (
          <div className="button-row full">
            {connectors.map((c) => (
              <button
                key={c.uid}
                type="button"
                className="btn"
                onClick={() => {
                  setResult(null);
                  connect({ connector: c });
                }}
              >
                Connect {c.name}
              </button>
            ))}
          </div>
        ) : (
          <>
            <div className="kv full">
              <span>Connected</span>
              <b className="mono-sm">{address}</b>
            </div>
            <div className="button-row full">
              <button type="button" className="btn" disabled={busy} onClick={link}>
                {busy ? "Waiting…" : "Sign and link this wallet"}
              </button>
            </div>
          </>
        )}
        <Outcome result={result} />
      </div>
    </div>
  );
}

export function UnlinkButton({ linkId }: { linkId: string }) {
  const { busy, result, run } = useRun();
  return (
    <>
      <button type="button" className="btn" disabled={busy} onClick={() => run(() => unlinkWalletAction(linkId))}>
        Unlink
      </button>
      <Outcome result={result} />
    </>
  );
}

export function NominateForm({
  wallets,
}: {
  wallets: { id: string; label: string }[];
}) {
  const { busy, result, run } = useRun();
  return (
    <form className="panel" action={(f) => run(() => nominateSignerAction(f))}>
      <div className="head">Nominate a signer for a value band</div>
      <div className="form" style={{ padding: "0 20px 18px" }}>
        <div className="field full">
          <label htmlFor="walletLinkId">Wallet</label>
          <select id="walletLinkId" name="walletLinkId" required defaultValue="">
            <option value="" disabled>
              Choose a linked wallet
            </option>
            {wallets.map((w) => (
              <option key={w.id} value={w.id}>
                {w.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="scope">May sign</label>
          <select id="scope" name="scope" defaultValue="award">
            <option value="award">Awards</option>
            <option value="payment">Payments</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="minAmount">From (USDC)</label>
          <input id="minAmount" name="minAmount" required inputMode="decimal" defaultValue="0" />
        </div>
        <div className="field">
          <label htmlFor="maxAmount">Up to (USDC)</label>
          <input id="maxAmount" name="maxAmount" required inputMode="decimal" placeholder="10000" />
        </div>
        <div className="field">
          <label htmlFor="expiresInDays">Expires in (days, optional)</label>
          <input id="expiresInDays" name="expiresInDays" inputMode="numeric" placeholder="never" />
        </div>
        <Outcome result={result} />
        <div className="button-row full">
          <button type="submit" className="btn" disabled={busy || wallets.length === 0}>
            {busy ? "Saving…" : "Nominate"}
          </button>
        </div>
      </div>
    </form>
  );
}

export function RevokeSignerButton({ signerId }: { signerId: string }) {
  const { busy, result, run } = useRun();
  return (
    <>
      <button type="button" className="btn" disabled={busy} onClick={() => run(() => revokeSignerAction(signerId))}>
        Revoke
      </button>
      <Outcome result={result} />
    </>
  );
}
