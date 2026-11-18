"use client";

import { loadBid } from "@/lib/bidStore";
import { chain } from "@/lib/chain";
import { describeTxError } from "@/lib/txError";
import {
  type CommitmentRead,
  FILE_NAMES_SUBJECT_SAY,
  type RevealSecret,
  fileStillOffered,
  mayRederive,
  mayRevealFrom,
  readRevealFile,
  recordForSubject,
  rederive,
  revealFigures,
  revealPlan,
  revealSubject,
  revealTarget,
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
 * THIS COMPONENT DECIDES NOTHING. Every rule it enforces is a function in `lib/v2/bidReveal.ts`,
 * because there is no jsdom in this suite and a rule that lives in JSX can only be asserted as
 * source text — and each of these rules costs a deposit when it is lost. What this file does is
 * read the chain, ask, and render the sentence it is given:
 *
 *   `revealSubject`     whose commitment to read, and why it is that address
 *   `recordForSubject`  this browser's record, only if it really is that address's record
 *   `revealTarget`      whether there is anything to open: unreadable, absent, already done, live
 *   `revealPlan`        the record, then a re-derivation, then the file — each admitted by recompute
 *   `mayRederive`       whether THIS wallet can produce the secret again, and which one must
 *   `rederive`          the signature itself, and the candidate it builds
 *   `mayRevealFrom`     whether THIS wallet may send the transaction, which is a different question
 *
 * WHO HAS WHICH RECOVERY. An ordinary wallet has both: it signed its own secret, so the signature
 * can be given again. A company Safe has the file alone — `CommitBid` refuses a Safe the signature
 * path and seals it with a random salt — so for a Safe this panel asks for the file and never for a
 * wallet prompt. That is read off the record's `saltSource`, which is a recorded fact.
 *
 * THE SENDER IS STILL NOT ALWAYS THE PERSON AT THE KEYBOARD. For a Safe's bid the browser may be
 * connected as an owner. `revealBid` recomputes the commitment preimage over `msg.sender`, so the
 * only account that can send is the one the commitment names, and the surface says which rather
 * than letting the wallet submit from whatever is active.
 *
 * THE WRITE IS PINNED TO THE ADDRESS THE CANDIDATE WAS CHECKED AGAINST, carried out of
 * `mayRevealFrom` rather than read back off the live connection. `writeContractAsync` with no
 * `account` submits from the connector's active account at the moment of submission, so a wallet
 * switched while the confirmation dialog is open would send the reveal under a different
 * `msg.sender` — which is `CommitmentMismatch`, a lost deposit, and the one window no guard before
 * the call can reach.
 *
 * THE HASH IS HELD THE MOMENT THE WALLET RETURNS IT, BEFORE THE RECEIPT IS WAITED FOR. From there
 * on a reveal exists whatever this client learns next, so a receipt wait that throws — a rate
 * limited node, a dropped connection — must never report that nothing happened. This is the defect
 * `3348574` fixed on the commit surface one phase earlier and this surface inherited anyway; the
 * shape is that commit's.
 *
 * NOTHING IS OFFERED ON A FAILED READ. The commitment is the only thing that can say whether a
 * secret is the right one, so a `getBid` that did not answer leaves the surface with no oracle and
 * it says so instead of guessing. An already-revealed bid is the same shape of answer: done, and
 * nothing offered.
 *
 * AND NO BRANCH IS A DEAD END. Every `reveal: false` answer hides the file input, and an uploaded
 * file can be the reason the wrong bid is being read — so the control that removes the file is
 * rendered outside that branch, wherever a file is loaded. Before the fix the only way back was a
 * page reload, which nothing on screen mentioned.
 */
type Stage = "idle" | "signing" | "sending" | "done" | "unconfirmed" | "failed";

export const REVEAL_SENT_SAY =
  "Revealed. The registry now holds your price and your delivery time, and they are compared against the other revealed bids at award. Keep the reveal file until the tender is awarded and your deposit is settled.";
export const REVEAL_UNCONFIRMED_SAY =
  "Your wallet submitted the reveal and returned its hash, so the transaction exists — what failed is this page reading its receipt. Check the chain below before doing anything else: if it landed, the panel will say the bid is already revealed and nothing further is needed. If it did not land the reveal is offered again, because a commitment the chain still reports as sealed is still revealable, and a second transaction that arrives after the first costs only its gas.";
export const REVEAL_REVERTED_SAY =
  "The reveal transaction was mined and reverted, so the bid is still sealed and the gas is spent. The registry recomputes the commitment from the price, the delivery time, the proposal hash and the secret, over the account that sent it — so a revert here means one of those is not what the commitment hides. Try the next recovery below before the reveal window closes.";
export const CONNECT_TO_LOOK_SAY =
  "Connect a wallet to open a sealed bid. Which bid there is to open, and which account may open it, are both facts about an address rather than about your sign-in.";
export const READING_COMMITMENT_SAY =
  "Reading the commitment this tender holds for your bid, which is what every candidate secret is checked against.";
export const EARLIER_ATTEMPT_SAY =
  "A reveal was already submitted from this page and this page does not know what became of it. The chain still reports this bid as sealed, so it is still revealable and the button below is live: if the earlier transaction lands first this one reverts and costs only its gas, which is cheaper than a reveal window that closes. Reload if you would rather read the chain fresh.";
export const DROP_FILE_SAY =
  "Removing the file puts this panel back to the bid your own browser and your connected wallet point at. It sends nothing and deletes nothing from your disk.";

/** What each recovery is called on screen, in one place so a source cannot be added without words. */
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

  /** This browser's record for the bid being opened, or null if it holds none for that address. */
  const [record, setRecord] = useState<RevealSecret | null>(null);
  /** A salt re-derived in this session. Never trusted: `revealPlan` recomputes it like the rest. */
  const [derived, setDerived] = useState<RevealSecret | null>(null);
  /** An uploaded reveal file, parsed. */
  const [file, setFile] = useState<RevealSecret | null>(null);
  /** What `getBid` answered, or `{ ok: false }` when it would not answer at all. */
  const [chainBid, setChainBid] = useState<CommitmentRead | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [message, setMessage] = useState<string>();
  /**
   * The hash, from the moment the wallet returns it — BEFORE the receipt is waited for, which is
   * the whole point. A reveal mined while the receipt wait throws otherwise left this panel saying
   * nothing was revealed over a transaction that exists.
   */
  const [sent, setSent] = useState<Hex>();

  /**
   * Whose bid this is, and why. `revealSubject`'s decision and not this component's: the record
   * outranks an uploaded file, because a file naming a stranger used to make the whole panel about
   * the stranger with no way back.
   */
  const subjectOf = revealSubject({ record, file }, address ?? null);
  const subject = subjectOf.subject;

  // The record is read for the SUBJECT and kept only if it really is that address's record;
  // `recordForSubject` refuses a hand-edited record whose bidder disagrees with its storage key,
  // which would otherwise oscillate because the subject is derived from the record.
  //
  // AND THE RE-DERIVATION IS DROPPED WITH IT. A salt derived for one bid judged against another
  // bid's commitment produces a rejection sentence about a signature the bidder never gave for it.
  useEffect(() => {
    setRecord(
      subject === null ? null : recordForSubject(loadBid(chainId, rfqId, subject), subject),
    );
    setDerived(null);
  }, [subject, chainId, rfqId]);

  const look = useCallback(async () => {
    if (subject === null) {
      setChainBid(null);
      return;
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
      setChainBid({ ok: true, commitHash: bid.commitHash, revealed: bid.revealed });
    } catch (e) {
      // A read that did not answer is its own state and never an empty commitment: telling a bidder
      // with a live sealed bid that there is nothing here is how a reveal deadline is slept through.
      console.error("the commitment a reveal would open could not be read", e);
      setChainBid({ ok: false });
    }
  }, [config, registry, rfqId, chainId, subject]);

  useEffect(() => {
    void look();
  }, [look]);

  const target = chainBid === null ? null : revealTarget(chainBid);
  /**
   * THE COMMITMENT THE CHAIN STILL REPORTS AS SEALED, or null. This is the only thing that says
   * whether this bid is revealable at all, and it is the authority on BOTH halves of that: which
   * hash a candidate has to open, and whether the reveal is still worth sending. `revealTarget`
   * answers null the moment `getBid` says `revealed`, so nothing below has to keep its own count of
   * what this tab has already tried.
   */
  const sealedCommitment = target !== null && target.reveal ? target.commitHash : null;
  /** The three candidates in the one order, each admitted only by the recompute against the chain. */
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
  /** Whether the connected account may SEND it, which is not whether a secret was found. */
  const sender = use === null ? null : mayRevealFrom(use.secret, address ?? null);
  /** Whether the connected account may DERIVE it again, and which address must. */
  const deriver = mayRederive(record, address ?? null);
  const wrongChain = isConnected && walletChain !== chainId;
  const busy = stage === "signing" || stage === "sending";

  /**
   * THE GATE. A commitment the CHAIN still reports as sealed, a candidate that opens it, and an
   * account the registry will accept as its sender. They are separate conditions because they fail
   * separately: the right secret from the wrong wallet is exactly as doomed as the wrong secret
   * from the right one.
   *
   * WHAT IS DELIBERATELY NOT IN HERE IS `sent`. Round 1 ended this expression with
   * `sent === undefined` and the comment "a second reveal can only revert", which was false in the
   * two states round 1 itself added: a receipt that came back reverted leaves the bid sealed and
   * tells the bidder to try the next recovery, and a submission this page could not confirm may
   * never have landed at all. Both left a live unrevealed commitment behind a dead button — the
   * dead end this surface had already been fixed for once, recreated on the transaction half.
   *
   * Whether a reveal is still worth sending is a question about the chain, and `sealedCommitment`
   * is the chain's answer: `revealTarget` turns `getBid().revealed` into null the moment the reveal
   * lands, so nothing here needs to keep its own count of what this tab has tried. A bidder whose
   * earlier attempt's fate is unknown is TOLD that and allowed to try again, which is both true
   * statements at once rather than one of them.
   */
  const canReveal =
    sealedCommitment !== null &&
    use !== null &&
    sender?.may === true &&
    isConnected &&
    !wrongChain &&
    !busy;

  async function reveal() {
    const chosen = plan?.use ?? null;
    if (chosen === null) return;
    // Re-asserted at the call. A disabled button is a rendering decision; this is the transaction
    // whose `msg.sender` the registry hashes, and the only one that can return the deposit.
    const sending = mayRevealFrom(chosen.secret, address ?? null);
    if (!sending.may) {
      setMessage(sending.say);
      setStage("failed");
      return;
    }
    setMessage(undefined);
    setStage("sending");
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
      // Nothing left the wallet, so "nothing was revealed" is true here and only here.
      setMessage(describeTxError(e));
      setStage("failed");
      return;
    }
    // Before the wait, because from here on a reveal exists whatever this client learns next.
    setSent(txHash);
    let status: "success" | "reverted";
    try {
      status = (await waitForTransactionReceipt(config, { hash: txHash, chainId: chainId as never }))
        .status;
    } catch (e) {
      console.error("the reveal's receipt could not be read", e);
      setMessage(REVEAL_UNCONFIRMED_SAY);
      setStage("unconfirmed");
      return;
    }
    if (status !== "success") {
      setMessage(REVEAL_REVERTED_SAY);
      setStage("failed");
      return;
    }
    setMessage(undefined);
    setStage("done");
  }

  /**
   * The signature, and the candidate it produces — a CANDIDATE and nothing more. `rederive` composes
   * it in the tested layer: which arrangement, which signer, and that only the salt is replaced. It
   * goes into `revealPlan` like the file does and is admitted only if it recomputes to the
   * commitment the chain holds, because RFC 6979 determinism is not a guarantee.
   */
  async function derive() {
    if (record === null || !deriver.may) return;
    setMessage(undefined);
    setStage("signing");
    const again = await rederive({
      record,
      offer: deriver,
      registry,
      sign: (m) => signMessageAsync({ message: m, account: deriver.derivedBy }),
    });
    setStage("idle");
    if (!again.ok) {
      setMessage(again.say);
      return;
    }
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
      setMessage(parsed.say);
      return;
    }
    setMessage(undefined);
    setFile(parsed.secret);
  }

  /**
   * The way back out of a file that named the wrong bid. It is why no branch here is a dead end.
   *
   * AND IT CLEARS THE RECORD WITH IT, which is not tidiness. The subject falls back record → file →
   * connected, and the record is loaded FOR the subject — so a file that named another address for
   * which this browser happens to hold a record left that record deciding the subject after the
   * file was gone. Dropping both lets the subject fall back to the connected wallet and the effect
   * reload the record for it, which is the only thing that makes this control the way back it says
   * it is. The derivation goes too: it belongs to a record that is no longer the subject's.
   */
  function dropFile() {
    setFile(null);
    setRecord(null);
    setDerived(null);
    setMessage(undefined);
  }

  if (stage === "done") {
    return (
      <div className="panel">
        <div className="head">
          Your bid<span className="hint">revealed</span>
        </div>
        <div className="note">
          <b>{REVEAL_SENT_SAY}</b>
          <br />
          <span className="mono-sm">{sent}</span>
        </div>
      </div>
    );
  }

  if (stage === "unconfirmed") {
    return (
      <div className="panel">
        <div className="head">
          Your bid<span className="hint">submitted, not confirmed here</span>
        </div>
        <div className="note warn" role="alert">
          <b>Submitted.</b> {REVEAL_UNCONFIRMED_SAY}
          <br />
          <span className="mono-sm">{sent}</span>
        </div>
        <div className="panel-body">
          <button
            className="btn-primary"
            type="button"
            onClick={() => {
              setStage("idle");
              void look();
            }}
          >
            Check the chain for it
          </button>
          <span className="under-button">This sends no transaction and spends nothing.</span>
        </div>
      </div>
    );
  }

  return (
    <div className="panel">
      <div className="head">
        Reveal your sealed bid<span className="hint">RFQ {rfqId}</span>
      </div>
      <div className="note">
        A sealed bid is opened by re-supplying the exact secret it was sealed with. Every candidate
        secret below is checked by recomputing the commitment and comparing it against the one this
        tender holds on chain, so nothing is sent on the strength of where it came from.
      </div>

      {!isConnected ? (
        <div className="panel-body">
          <div className="note">{CONNECT_TO_LOOK_SAY}</div>
          <div className="button-row">
            {connectors.map((c) => (
              <button
                className="btn-primary"
                type="button"
                key={c.uid}
                onClick={() => connect({ connector: c })}
              >
                Connect {c.name}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <>
          <div className="kv">
            <span>The bid being opened</span>
            <b className="mono-sm">{subject ?? "—"}</b>
          </div>
          <div className="kv">
            <span>Connected now</span>
            <b className="mono-sm">{address}</b>
          </div>
          {record !== null && (
            <div className="kv">
              <span>Secret derived by</span>
              <b className="mono-sm">
                {record.derivedBy ?? "nobody — this bid's secret was random"}
              </b>
            </div>
          )}

          {/* OUTSIDE EVERY target BRANCH, because an uploaded file is one of the things that can put
              the wrong bid in front of a refusal that hides the file input. This is the way back. */}
          {subjectOf.from === "file" && (
            <div className="note warn" role="alert">
              {FILE_NAMES_SUBJECT_SAY}
            </div>
          )}
          {file !== null && (
            <div className="panel-body">
              <button className="btn" type="button" onClick={dropFile}>
                Remove the uploaded file
              </button>
              <span className="under-button">{DROP_FILE_SAY}</span>
            </div>
          )}

          {target === null ? (
            <div className="note">{READING_COMMITMENT_SAY}</div>
          ) : !target.reveal ? (
            <>
              <div className="note warn" role="alert">
                {target.say}
              </div>
              <div className="panel-body">
                <button className="btn" type="button" onClick={() => void look()}>
                  Read the chain again
                </button>
                <span className="under-button">
                  This sends no transaction and spends nothing.
                </span>
              </div>
            </>
          ) : (
            <>
              <div className="kv">
                <span>The commitment on chain</span>
                <b className="mono-sm">{target.commitHash}</b>
              </div>

              {/* Each candidate that was tried and refused, named, in the order it was tried. */}
              {plan?.rejected.map((r) => (
                <div className="note warn" role="alert" key={r.source}>
                  <b>{SOURCE_NAMES[r.source]} did not open it.</b> {r.say}
                </div>
              ))}

              {use !== null && (
                <div className="panel-body">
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
                  {sender !== null && !sender.may && (
                    <div className="note warn" role="alert">
                      {sender.say}
                    </div>
                  )}
                </div>
              )}

              {plan?.next === "signature" && (
                <div className="panel-body">
                  <div className="note">
                    The secret for this bid was derived from a wallet signature, so it can be
                    produced again by signing the same message from the address named above.
                  </div>
                  {deriver.may ? (
                    <>
                      <button
                        className="btn"
                        type="button"
                        disabled={busy}
                        onClick={() => void derive()}
                      >
                        {stage === "signing" ? "Signing…" : "Sign the secret again"}
                      </button>
                      <span className="under-button">
                        This signs a message and sends no transaction. What it produces is checked
                        against the commitment before anything is offered.
                      </span>
                    </>
                  ) : (
                    "say" in deriver && (
                      <div className="note warn" role="alert">
                        {deriver.say}
                      </div>
                    )
                  )}
                </div>
              )}

              {fileStillOffered({ matched: use !== null, failed: stage === "failed" }) && (
                <div className="panel-body">
                  <label className="field full" htmlFor="revealFile">
                    Upload the reveal file you downloaded when you sealed this bid
                  </label>
                  <input
                    id="revealFile"
                    type="file"
                    accept="application/json,.json"
                    onChange={(e) => void chooseFile(e.target.files?.[0])}
                  />
                  <span className="under-button">
                    The file never leaves this browser. It is read here, its commitment is
                    recomputed, and only a file that opens the commitment above is used.
                  </span>
                </div>
              )}

              <div className="panel-body">
                {wrongChain ? (
                  <button
                    className="btn-primary"
                    type="button"
                    onClick={() => switchChain({ chainId: chainId as never })}
                  >
                    Switch to {chain.name}
                  </button>
                ) : (
                  <button
                    className="btn-primary"
                    type="button"
                    disabled={!canReveal}
                    onClick={() => void reveal()}
                  >
                    {stage === "sending" ? "Revealing on chain…" : "Reveal this bid"}
                  </button>
                )}
                <span className="under-button">
                  Your wallet signs. Nothing is revealed until you approve it there, and this
                  application never holds a key.
                </span>
              </div>

              {sent !== undefined && (
                <div className="note warn" role="alert">
                  <b>An earlier attempt is unaccounted for.</b> {EARLIER_ATTEMPT_SAY}
                  <br />
                  <span className="mono-sm">{sent}</span>
                </div>
              )}

              {message && (
                <div className="note warn" role="alert">
                  {stage === "failed" && sent === undefined && <b>Nothing was revealed. </b>}
                  {message}
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
