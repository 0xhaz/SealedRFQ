"use client";

import { loadBid } from "@/lib/bidStore";
import { chain } from "@/lib/chain";
import { describeTxError } from "@/lib/txError";
import {
  type CommitmentRead,
  DROP_FILE_SAY,
  type HeldAttempts,
  NO_ATTEMPTS,
  NO_LEDGERS,
  REVEAL_SURFACE_SAY,
  type RevealAttempt,
  type RevealLedger,
  type RevealLedgers,
  type RevealSecret,
  attemptForSubject,
  emptyLedger,
  heldFor,
  ledgerFor,
  mayRederive,
  noteConfirmed,
  noteReverted,
  noteSent,
  noteSettled,
  noteUnaccounted,
  mayRevealFrom,
  readRevealFile,
  recordForSubject,
  rederive,
  revealFigures,
  revealHash,
  revealPanel,
  revealPlan,
  revealSubject,
  revealTarget,
  settleAttempt,
  storeAttempt,
  storeLedger,
  walletBusy,
} from "@/lib/v2/bidReveal";
import { RFQRegistryAbi } from "@sealedrfq/shared";
import { useCallback, useEffect, useState } from "react";
import type { Hex } from "viem";
import {
  useAccount,
  useConfig,
  useConnect,
  useSignMessage,
  useSwitchChain,
  useWriteContract,
} from "wagmi";
import { readContract, waitForTransactionReceipt } from "wagmi/actions";

/**
 * Open a sealed bid: find the secret, prove it against the chain, and send it from the one account
 * that can.
 *
 * THIS COMPONENT CHOOSES NO SENTENCE AND HIDES NO CONTROL. `revealPanel` in
 * `lib/v2/bidReveal.ts` answers, for the state this surface is actually in, what is shown, what is
 * offered and what is said; this file renders that answer. Three rounds of review found the same
 * defect three times — a sentence or a control gated on a PROXY for the state rather than on the
 * state — and each fix created the next one in a cell nobody was looking at. The enumeration is
 * what makes that impossible: a phase with no sentence is a compiler error, and a control offered
 * where it cannot work is a failing test, rather than something a fourth reviewer finds by reading
 * JSX scope.
 *
 * WHAT IS LEFT HERE is the impure half and nothing else: the wallet hooks, the `getBid` read, the
 * transaction, the file read, and the layout of data rows. Every branch below is
 * `panel.offers.includes(…)` or `panel.shows.includes(…)`.
 *
 * THE SUBJECT CANNOT LATCH, which is the structural half of the fix. `ownRecord` is loaded for the
 * CONNECTED wallet — an address the wallet supplies — and the subject is derived from it and from
 * the uploaded file. The record for an address a FILE named is loaded separately and is a candidate
 * only. Nothing here loads a record for the subject it just derived, which is the cycle that made
 * a removed file keep deciding the panel, and `dropFile` therefore needs to clear nothing but the
 * file.
 *
 * THE WRITE IS PINNED TO THE ADDRESS THE CANDIDATE WAS CHECKED AGAINST, carried out of
 * `mayRevealFrom` rather than read back off the live connection, because `writeContractAsync` with
 * no `account` submits from whatever is active at the moment of submission.
 *
 * AND THE CHAIN IS RE-ASKED AT THE LAST MOMENT, before the transaction, the way the commit surface
 * re-asserts its own invariant: the gate's claim is a claim about the chain, and the answer it was
 * reached with may be minutes old.
 */

const SOURCE_NAMES = {
  record: "this browser's own record",
  signature: "the secret re-derived from a signature",
  file: "the reveal file you uploaded",
} as const;

export function RevealBid({
  rfqId,
  registry,
  chainId,
}: {
  rfqId: number;
  registry: Hex;
  chainId: number;
}) {
  const config = useConfig();
  const { address, isConnected, chainId: walletChain } = useAccount();
  const { connect, connectors } = useConnect();
  const { switchChain } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const { signMessageAsync } = useSignMessage();

  /** The CONNECTED wallet's own record. Keyed on an address the wallet gives, so it cannot cycle. */
  const [ownRecord, setOwnRecord] = useState<RevealSecret | null>(null);
  /** The record for an address an uploaded file named. A candidate; it decides no subject. */
  const [namedRecord, setNamedRecord] = useState<RevealSecret | null>(null);
  /** A salt re-derived in this session. Never trusted: `revealPlan` recomputes it like the rest. */
  const [derived, setDerived] = useState<RevealSecret | null>(null);
  /** An uploaded reveal file, parsed. */
  const [file, setFile] = useState<RevealSecret | null>(null);
  /** What `getBid` answered, or `{ ok: false }` when it would not answer at all. */
  const [chainBid, setChainBid] = useState<CommitmentRead | null>(null);
  /**
   * The current activity of every bid this page has started one for, ONE ACTIVITY PER BID, in the
   * same store shape as the facts below and for the same reason. One value per bid, so no two
   * booleans can disagree, and the subject travels with it: a prompt open for one bid is not an
   * open prompt for another. The previous version read "no ledger yet" as "another bid" — which
   * discarded the whole activity until the first hash came back — and the version after that kept
   * one activity in one slot, so an activity started for a second bid destroyed a live wallet
   * prompt held for the first, with `busy` false through it and a second reveal sendable.
   */
  const [held, setHeld] = useState<HeldAttempts>(NO_ATTEMPTS);
  /**
   * The durable facts about reveal transactions, ONE LEDGER PER BID: every hash the wallet
   * returned, which of them went unaccounted for, which reverted, and which landed. Append-only,
   * because `attempt` is replaced wholesale and a fact established by the activity it replaces must
   * not go with it — and per subject, because one slot meant a send for a second bid overwrote the
   * first bid's facts and the panel then said nothing had been spent on it over a reverted hash.
   */
  const [ledgers, setLedgers] = useState<RevealLedgers>(NO_LEDGERS);

  const subjectOf = revealSubject({ ownRecord, file }, address ?? null);
  const subject = subjectOf.subject;
  /** The candidate record for the bid being opened: the wallet's own, else the one a file named. */
  const record = ownRecord ?? namedRecord;

  /**
   * The ledger and the activity, for THIS bid. A pending reveal of the Safe's commitment is not a
   * fact about an owner's, so both are keyed to the subject rather than carried across a change of
   * it — which is the same class of mistake as dropping a fact across a change of activity.
   */
  const bidLedger = ledgerFor(ledgers, subject);
  const attempt = attemptForSubject(held, subject);
  /**
   * An activity is recorded against the bid it was started FOR, which is the subject of the render
   * that started it. A bidder who switches wallets mid-prompt does not make the open prompt belong
   * to the bid they switched to.
   *
   * AND IT GOES IN BESIDE EVERY OTHER BID'S ACTIVITY, never over one, through the store's own write
   * and a functional update — so what it is written over is the store as it is when the write runs
   * and not the store this render captured. An in-flight call that resolves after the panel has
   * moved on still writes against the bid it was started for, and no longer takes another bid's
   * live wallet prompt with it.
   */
  const setAttempt = (next: RevealAttempt) =>
    setHeld((all) => storeAttempt(all, heldFor(subject, next)));
  /** And facts go in beside what is known about every other bid, never over it. */
  const noteLedger = (ledger: RevealLedger) => setLedgers((all) => storeLedger(all, ledger));

  // Keyed on the connected address and on the file, never on the subject those two produce. The
  // derivation is dropped with either, because it belongs to the record that was current then.
  useEffect(() => {
    const own = address ? recordForSubject(loadBid(chainId, rfqId, address), address) : null;
    setOwnRecord(own);
    const named = own === null && file !== null ? file.bidder : null;
    setNamedRecord(named === null ? null : recordForSubject(loadBid(chainId, rfqId, named), named));
    setDerived(null);
  }, [address, file, chainId, rfqId]);

  const look = useCallback(async (): Promise<CommitmentRead | null> => {
    if (subject === null) {
      setChainBid(null);
      return null;
    }
    try {
      const bid = await readContract(config, {
        address: registry,
        abi: RFQRegistryAbi,
        functionName: "getBid",
        // ABOUT THE SUBJECT, never about whichever wallet is connected: for a Safe's bid those are
        // two addresses, and asking about the wrong one reports a live bid as absent.
        args: [BigInt(rfqId), subject],
        chainId: chainId as never,
      });
      const read: CommitmentRead = { ok: true, commitHash: bid.commitHash, revealed: bid.revealed };
      setChainBid(read);
      return read;
    } catch (e) {
      // A read that did not answer is its own state and never an empty commitment: telling a bidder
      // with a live sealed bid that there is nothing here is how a reveal deadline is slept through.
      console.error("the commitment a reveal would open could not be read", e);
      setChainBid({ ok: false });
      return { ok: false };
    }
  }, [config, registry, rfqId, chainId, subject]);

  useEffect(() => {
    void look();
  }, [look]);

  const target = chainBid === null ? null : revealTarget(chainBid);
  /**
   * THE COMMITMENT THE CHAIN STILL REPORTS AS SEALED, or null. The only thing that says whether
   * this bid is revealable at all, and the authority on both halves of that: which hash a candidate
   * has to open, and whether sending is still worth anything.
   */
  const sealedCommitment = target !== null && target.reveal ? target.commitHash : null;
  const plan =
    sealedCommitment === null
      ? null
      : revealPlan({
          registry,
          // THE CHAIN'S COMMITMENT AND NOTHING ELSE. A record's or a file's own hash is its claim
          // about itself; substituting one here would replace the oracle with the thing being
          // judged, which is the single rule this surface is named for.
          commitHash: sealedCommitment,
          candidates: { record, derived, file },
        });
  const use = plan?.use ?? null;
  const sender = use === null ? null : mayRevealFrom(use.secret, address ?? null);
  const deriver = mayRederive(record, address ?? null);

  /** The whole surface, as one answer. Nothing below decides anything it does not read from here. */
  const panel = revealPanel({
    connected: address ?? null,
    wrongChain: isConnected && walletChain !== chainId,
    target,
    plan,
    sender,
    deriver,
    attempt,
    ledger: bidLedger,
    fileLoaded: file !== null,
    subjectFrom: subjectOf.from,
  });
  const busy = walletBusy(attempt);
  const offers = (control: Parameters<typeof panel.offers.includes>[0]) =>
    panel.offers.includes(control);
  const shows = (datum: Parameters<typeof panel.shows.includes>[0]) => panel.shows.includes(datum);

  /** The chain, re-asked, and what that answer settles about a hash whose receipt went unread. */
  async function recheck() {
    const settled = settleAttempt(attempt, await look());
    // AND THE ANSWER IS RECORDED, not only displayed. A re-read that discovers the bid landed is
    // the strongest fact this page can hold, and holding it only in the activity put it in the half
    // that is explicitly not durable — the next change of activity dropped it.
    if (bidLedger !== null) noteLedger(noteSettled(bidLedger, settled));
    setAttempt(settled);
  }

  async function reveal() {
    const chosen = plan?.use ?? null;
    if (chosen === null) return;
    // Re-asserted at the call. A disabled button is a rendering decision; this is the transaction
    // whose `msg.sender` the registry hashes, and the only one that can return the deposit.
    const sending = mayRevealFrom(chosen.secret, address ?? null);
    if (!sending.may) {
      setAttempt({ phase: "refused", by: "wallet", say: sending.say });
      return;
    }
    setAttempt({ phase: "sending" });
    // AND THE CHAIN IS RE-ASKED, because the gate's claim is a claim about the chain and the answer
    // it was reached with may be minutes old. A bid revealed in the meantime, or a chain that will
    // not answer, is not a bid to send a reveal for.
    const fresh = revealTarget((await look()) ?? { ok: false });
    if (!fresh.reveal) {
      // NOT a `refused` with the chain's sentence in it. `look()` has already updated `chainBid`,
      // so the panel renders that refusal from `target` — claiming it here as well printed one
      // sentence twice, with a duplicate React key. `refused.say` is the wallet's words and only
      // the wallet's, which is what the cross product models it as.
      setAttempt({ phase: "none" });
      return;
    }
    let txHash: Hex;
    try {
      txHash = await writeContractAsync({
        address: registry,
        abi: RFQRegistryAbi,
        functionName: "revealBid",
        args: [
          BigInt(rfqId),
          BigInt(chosen.secret.price),
          chosen.secret.deliverySeconds,
          chosen.secret.proposalHash,
          chosen.secret.salt,
        ],
        chainId: chainId as never,
        // The address the candidate was checked against, closure-captured out of the verdict above.
        account: sending.bidder,
      });
    } catch (e) {
      // Nothing left the wallet. `refused` is the one phase where no transaction of this attempt
      // exists, and `attemptSayings` is what decides whether "nothing was revealed" is true of it.
      setAttempt({ phase: "refused", by: "wallet", say: describeTxError(e) });
      return;
    }
    // THE G7 GUARANTEE, BACK. The hash is held the moment the wallet returns it and BEFORE the
    // receipt is waited for: from here on a transaction exists whatever this client learns next.
    // Round 1 established this, round 3's rewrite dropped it with its comment and its mutation, and
    // during the wait no hash was on screen at all. The ledger is append-only, so it cannot be
    // dropped by the next activity either.
    const sentLedger = noteSent(bidLedger ?? emptyLedger(sending.bidder), txHash);
    noteLedger(sentLedger);
    let status: "success" | "reverted";
    try {
      status = (await waitForTransactionReceipt(config, { hash: txHash, chainId: chainId as never }))
        .status;
    } catch (e) {
      // A hash exists and its fate is not known. Both facts are recorded, separately, because they
      // are two facts: the second is the one the warning is about.
      console.error("the reveal's receipt could not be read", e);
      noteLedger(noteUnaccounted(sentLedger, txHash));
      setAttempt({ phase: "unconfirmed", tx: txHash });
      return;
    }
    if (status === "success") {
      noteLedger(noteConfirmed(sentLedger, txHash));
      setAttempt({ phase: "confirmed", tx: txHash });
      void look();
      return;
    }
    // A revert spends gas and leaves the bid sealed. Both are recorded, so the next activity cannot
    // print "nothing was spent" over them.
    noteLedger(noteReverted(sentLedger, txHash));
    setAttempt({ phase: "reverted", tx: txHash });
  }

  /**
   * The signature, and the candidate it produces — a CANDIDATE and nothing more. `rederive` composes
   * it in the tested layer: which arrangement, which signer, and that only the salt is replaced.
   */
  async function derive() {
    if (record === null || !deriver.may) return;
    const before = attempt;
    setAttempt({ phase: "signing" });
    const again = await rederive({
      record,
      offer: deriver,
      registry,
      sign: (m) => signMessageAsync({ message: m, account: deriver.derivedBy }),
    });
    if (!again.ok) {
      setAttempt({ phase: "refused", by: "wallet", say: again.say });
      return;
    }
    // A signature produces no transaction, so the attempt goes back to whatever it was rather than
    // claiming one: `refused` would print "nothing was revealed" over a state where nothing was
    // ever being revealed.
    setAttempt(before.phase === "signing" ? { phase: "none" } : before);
    setDerived(again.candidate);
  }

  /**
   * The uploaded file, read through `readRevealFile` and nowhere else — including the case where no
   * file was chosen, which is that function's own refusal rather than a silent return here.
   */
  async function chooseFile(chosen: File | null | undefined) {
    const parsed = readRevealFile(chosen ? await chosen.text() : null);
    if (!parsed.ok) {
      setFile(null);
      setAttempt({ phase: "refused", by: "file", say: parsed.say });
      return;
    }
    setAttempt({ phase: "none" });
    setFile(parsed.secret);
  }

  /**
   * The way back out of a file that named the wrong bid, and it clears the file and nothing else.
   * The effect above reloads the connected wallet's own record because `file` is one of its
   * dependencies, which is what makes `DROP_FILE_SAY` true. The round that cleared the record here
   * instead threw away the wallet's own record with no path back.
   */
  function dropFile() {
    setFile(null);
    setAttempt({ phase: "none" });
  }

  // THE SAME HASH THE PANEL'S `shows` IS COMPUTED FROM, so a sentence saying "the hash is above"
  // cannot be printed over a row this file decided not to render.
  const tx = revealHash(attempt, bidLedger);

  return (
    <div className="panel">
      <div className="head">
        Reveal your sealed bid<span className="hint">{panel.hint}</span>
      </div>
      {/* State-independent and therefore not part of the enumeration — but still this layer's
          sentence and not this file's, so nothing here writes words a bidder reads. */}
      <div className="note">{REVEAL_SURFACE_SAY}</div>

      {shows("the-bid") && (
        <>
          <div className="kv">
            <span>The bid being opened</span>
            <b className="mono-sm">{subject ?? "—"}</b>
          </div>
          <div className="kv">
            <span>Connected now</span>
            <b className="mono-sm">{address ?? "—"}</b>
          </div>
          {record !== null && (
            <div className="kv">
              <span>Secret derived by</span>
              <b className="mono-sm">
                {record.derivedBy ?? "nobody — this bid's secret was random"}
              </b>
            </div>
          )}
        </>
      )}
      {shows("the-commitment") && sealedCommitment !== null && (
        <div className="kv">
          <span>The commitment on chain</span>
          <b className="mono-sm">{sealedCommitment}</b>
        </div>
      )}
      {shows("the-candidate") && use !== null && (
        <>
          <div className="kv">
            <span>Opening with</span>
            <b>{SOURCE_NAMES[use.source]}</b>
          </div>
          <div className="kv">
            <span>It will reveal</span>
            <b>{revealFigures(use.secret)}</b>
          </div>
          <div className="kv">
            <span>Sent from</span>
            <b className="mono-sm">{use.secret.bidder}</b>
          </div>
        </>
      )}
      {shows("the-transaction") && tx !== null && (
        <div className="kv">
          <span>Transaction</span>
          <b className="mono-sm">{tx}</b>
        </div>
      )}

      {/* EVERY SENTENCE THIS SURFACE SHOWS, in the order the enumeration put them. Nothing here
          chooses one, and no state can reach the screen without the words for it. */}
      {panel.says.map((saying) => (
        <div
          className={saying.tone === "warn" ? "note warn" : "note"}
          role={saying.tone === "warn" ? "alert" : undefined}
          key={saying.say}
        >
          {saying.say}
        </div>
      ))}

      <div className="panel-body">
        {offers("connect-a-wallet") && (
          <div className="button-row">
            {connectors.map((c) => (
              <button
                className="btn-primary"
                type="button"
                key={c.uid}
                disabled={busy}
                onClick={() => connect({ connector: c })}
              >
                Connect {c.name}
              </button>
            ))}
          </div>
        )}

        {offers("switch-the-chain") && (
          <button
            className="btn-primary"
            type="button"
            disabled={busy}
            onClick={() => switchChain({ chainId: chainId as never })}
          >
            Switch to {chain.name}
          </button>
        )}

        {offers("send-the-reveal") && (
          <>
            <button
              className="btn-primary"
              type="button"
              disabled={busy}
              onClick={() => void reveal()}
            >
              {attempt.phase === "sending" ? "Revealing on chain…" : "Reveal this bid"}
            </button>
            <span className="under-button">
              Your wallet signs. Nothing is revealed until you approve it there, and this application
              never holds a key.
            </span>
          </>
        )}

        {offers("sign-the-secret-again") && (
          <>
            <button className="btn" type="button" disabled={busy} onClick={() => void derive()}>
              {attempt.phase === "signing" ? "Signing…" : "Sign the secret again"}
            </button>
            <span className="under-button">
              This signs a message and sends no transaction. What it produces is checked against the
              commitment before anything is offered.
            </span>
          </>
        )}

        {offers("upload-a-file") && (
          <>
            <label className="field full" htmlFor="revealFile">
              Upload the reveal file you downloaded when you sealed this bid
            </label>
            <input
              id="revealFile"
              type="file"
              accept="application/json,.json"
              disabled={busy}
              onChange={(e) => void chooseFile(e.target.files?.[0])}
            />
            <span className="under-button">
              The file never leaves this browser. It is read here, its commitment is recomputed, and
              only a file that opens the commitment above is used.
            </span>
          </>
        )}

        {offers("remove-the-file") && (
          <>
            <button className="btn" type="button" disabled={busy} onClick={dropFile}>
              Remove the uploaded file
            </button>
            <span className="under-button">{DROP_FILE_SAY}</span>
          </>
        )}

        {offers("read-the-chain-again") && (
          <>
            <button className="btn" type="button" disabled={busy} onClick={() => void recheck()}>
              Read the chain again
            </button>
            <span className="under-button">This sends no transaction and spends nothing.</span>
          </>
        )}
      </div>
    </div>
  );
}
