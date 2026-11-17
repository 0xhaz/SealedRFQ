"use client";

import { useState } from "react";
import { isAddress } from "viem";
import { refusalFrom, refusalIn } from "@/lib/v2/refusal";

/**
 * Ask the Concordium wallet for a proof, then have the server check it.
 *
 * The challenge comes from the server, never from here: a proof whose challenge the holder chose
 * shows only that they once held a credential, not that they are answering this tender now. The
 * statement comes back with it, so what the wallet is asked and what the server checks are the
 * same question — and so the supplier can read it before approving rather than after.
 */
type Phase = "idle" | "requesting" | "connecting" | "proving" | "verifying" | "done" | "failed";

type Recorded =
  | { status: "recorded"; tx: string }
  | { status: "already-qualified" }
  | { status: "not-recorded"; reason: string; detail: string };

type ChallengeResponse = {
  challenge: string;
  expiresAt: string;
  // biome-ignore lint/suspicious/noExplicitAny: passed to the wallet unchanged.
  statement: any;
  description: string;
};

export function ProveQualification({ tenderId }: { tenderId: number }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [description, setDescription] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [bidder, setBidder] = useState("");
  const [recorded, setRecorded] = useState<Recorded>();

  async function run() {
    setMessage(undefined);
    setRecorded(undefined);
    try {
      setPhase("requesting");
      const issued = await fetch("/api/concordium/challenge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenderId, bidder }),
      });
      // Through `refusalFrom`, because this route refuses in more than one shape: a malformed body
      // answers `{ error }`, and a session with no account or no active organisation answers
      // `{ reason, detail }` — the one refusal whose sentence names the next step, and the one this
      // line used to replace with "could not get a challenge".
      if (!issued.ok) throw new Error(await refusalFrom(issued, "could not get a challenge"));
      const { challenge, statement, description }: ChallengeResponse = await issued.json();
      setDescription(description);

      setPhase("connecting");
      // Imported here rather than at the top: it touches `window` and must not run on the server.
      const { detectConcordiumProvider } = await import("@concordium/browser-wallet-api-helpers");
      const wallet = await detectConcordiumProvider(2000).catch(() => {
        throw new Error(
          "No Concordium wallet found. Install the Concordium Wallet for Web and switch it to Testnet.",
        );
      });

      /**
       * Connect before asking for anything. Detecting the extension is not permission to use it:
       * the wallet keeps a per-origin allow list and refuses an unconnected site with "Site is not
       * whitelisted", which reads like a configuration problem on our end and is actually a consent
       * step that was never offered. `requestAccounts` is the current call — `connect` is
       * deprecated in favour of it — and it resolves without prompting once a site is allowed, so
       * running it every time costs a returning supplier nothing.
       */
      let accounts: string[];
      try {
        accounts = await wallet.requestAccounts();
      } catch {
        throw new Error(
          "The wallet refused the connection. Open the Concordium extension and allow this site, then try again.",
        );
      }
      if (accounts.length === 0) {
        // Connected, but with no account selected. The wallet documents an empty list as possible,
        // and a presentation needs a credential to speak for.
        throw new Error(
          "The wallet connected but shared no account. Select an account in the extension and try again.",
        );
      }

      setPhase("proving");
      const presentation = await wallet.requestVerifiablePresentation(challenge, statement);

      setPhase("verifying");
      const checked = await fetch("/api/concordium/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenderId, bidder, challenge, presentation }),
      });
      const result = await checked.json();
      if (!checked.ok || !result.ok) {
        // The server's reason is worth showing: it tells a supplier whether to try again. The body
        // is already parsed here, so this is the same reader applied to a value rather than a
        // response — both paths must say the same kind of thing.
        throw new Error(refusalIn(result, "the proof was refused"));
      }
      setRecorded(result.qualification);
      setPhase("done");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
      setPhase("failed");
    }
  }

  const validBidder = isAddress(bidder);
  const busy =
    phase === "requesting" ||
    phase === "connecting" ||
    phase === "proving" ||
    phase === "verifying";

  return (
    <div className="panel">
      <div className="head">
        Prove you may bid<span className="hint">Concordium · testnet</span>
      </div>

      <div className="note">
        Your wallet will show exactly what is being asked and prove it without sending us the
        underlying details. We learn whether the answer is yes, not what the answer was made of.
      </div>

      {description && <div className="note">{description}</div>}

      <div className="note warn">
        <b>What this does not establish.</b> A verified Concordium identity means an identity
        provider checked documents and has not revoked the credential. It is not evidence that a
        company is trading or solvent, that the signer may contract on its behalf, of beneficial
        ownership, or of any sanctions or debarment check. On testnet the issuer attests without
        checking anything at all.
      </div>

      <label className="note" style={{ display: "block" }}>
        <b>Bidder address</b>
        <input
          className="input"
          style={{ display: "block", width: "100%", marginTop: 4 }}
          value={bidder}
          onChange={(e) => setBidder(e.target.value.trim())}
          placeholder="0x…"
          spellCheck={false}
        />
      </label>
      <div className="note warn">
        <b>This binds the proof to that address; it does not prove you control it.</b> A proof made
        for one address is refused if it is submitted for another. Nothing here checks that you hold
        the address's key, and that check is not built yet.
      </div>

      <button
        className="btn-primary"
        type="button"
        onClick={run}
        disabled={busy || !validBidder}
      >
        {phase === "requesting" && "Asking for a challenge…"}
        {phase === "connecting" && "Allow this site in your wallet…"}
        {phase === "proving" && "Waiting for your wallet…"}
        {phase === "verifying" && "Checking the proof…"}
        {(phase === "idle" || phase === "failed" || phase === "done") && "Prove with Concordium"}
      </button>

      {phase === "done" && (
        <div className="note">
          <b>Proof accepted.</b> Your identity was established. The challenge it answered has been
          spent, so this proof cannot be presented again.
          {recorded?.status === "recorded" && (
            <>
              <br />
              <b>Qualification recorded on Arc testnet.</b>{" "}
              <span className="mono-sm">{recorded.tx}</span>
            </>
          )}
          {recorded?.status === "already-qualified" && (
            <>
              <br />
              <b>Already qualified.</b> This address already holds an unexpired qualification for
              this tender; nothing was sent.
            </>
          )}
        </div>
      )}

      {phase === "done" && recorded?.status === "not-recorded" && (
        <div className="note warn">
          <b>Accepted, but not recorded.</b> This is not a rejection of you.{" "}
          {recorded.reason === "nullifier-used"
            ? // The nullifier's subject is the organisation, so a spent one is this company's own
              // seat taken by a colleague's wallet — not a statement about the credential. The
              // agent's detail says exactly that, so it is shown rather than paraphrased here.
              `${recorded.detail}.`
            : `We could not write it on chain: ${recorded.detail}.`}{" "}
          {recorded.reason !== "nullifier-used" &&
            "The proof is spent, so once the cause is fixed you will need to prove again."}
        </div>
      )}

      {phase === "failed" && (
        <div className="note warn">
          <b>Not accepted.</b> {message}
        </div>
      )}
    </div>
  );
}
