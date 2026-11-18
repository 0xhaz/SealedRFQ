"use client";

import { type SavedBid, loadBid } from "@/lib/bidStore";
import { chain } from "@/lib/chain";
import { describeTxError } from "@/lib/txError";
import { deriveSecretOrRefusal } from "@/lib/v2/bidCommit";
import {
  type CommitmentRead,
  type RevealSecret,
  deriverKind,
  mayRederive,
  mayRevealFrom,
  readRevealFile,
  revealPlan,
  revealSubject,
  revealTarget,
} from "@/lib/v2/bidReveal";
import { RFQRegistryAbi } from "@sealedrfq/shared";
import { useCallback, useEffect, useState } from "react";
import { type Hex, formatUnits } from "viem";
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
 *   `revealSubject`  whose commitment to read, which is not always the connected wallet
 *   `revealTarget`   whether there is anything to open: unreadable, absent, already done, or live
 *   `revealPlan`     the record, then a re-derivation, then the file — each admitted by recompute
 *   `mayRederive`    whether THIS wallet can produce the secret again, and which one must
 *   `mayRevealFrom`  whether THIS wallet may send the transaction, which is a different question
 *
 * THE TWO ADDRESSES ARE NOT THE SAME ADDRESS, and keeping them apart is most of this surface. The
 * account that must SEND is the bidder: `revealBid` recomputes the commitment preimage over
 * `msg.sender`, so no other account can send this transaction at all. The account that can DERIVE
 * is whichever one signed at commit time, recorded as `derivedBy` — an owner's ordinary wallet for
 * a Safe's bid, or whichever colleague placed an EOA's bid. So the surface names both, and offers
 * each act only to the wallet that can perform it rather than offering a signature that would
 * produce a different secret or a transaction that would revert.
 *
 * THE WRITE IS PINNED TO THE ADDRESS THE CANDIDATE WAS CHECKED AGAINST, carried out of
 * `mayRevealFrom` rather than read back off the live connection. `writeContractAsync` with no
 * `account` submits from the connector's active account at the moment of submission, so a wallet
 * switched while the confirmation dialog is open would send the reveal under a different
 * `msg.sender` — which is `CommitmentMismatch`, a lost deposit, and the one window no guard before
 * the call can reach.
 *
 * NOTHING IS OFFERED ON A FAILED READ. The commitment is the only thing that can say whether a
 * secret is the right one, so a `getBid` that did not answer leaves the surface with no oracle and
 * it says so instead of guessing. An already-revealed bid is the same shape of answer: done, and
 * nothing offered.
 */
type Stage = "idle" | "signing" | "sending" | "done" | "failed";

const usdc = (v: bigint) => `${formatUnits(v, 6)} USDC`;

/** The figures a candidate would open the bid at, in words, beside the hash that hides them. */
function figures(secret: RevealSecret): string {
  let price: string;
  try {
    price = usdc(BigInt(secret.price));
  } catch {
    price = `${secret.price} (unreadable)`;
  }
  return `${price} · ${Math.round(secret.deliverySeconds / 86_400)} days to deliver`;
}

/** What each recovery is called on screen, in one place so a source cannot be added without words. */
const SOURCE_NAMES = {
  record: "this browser's own record",
  signature: "the secret re-derived from a signature",
  file: "the reveal file you uploaded",
} as const;

export const REVEAL_SENT_SAY =
  "Revealed. The registry now holds your price and your delivery time, and they are compared against the other revealed bids at award. Keep the reveal file until the tender is awarded and your deposit is settled.";
export const CONNECT_TO_LOOK_SAY =
  "Connect a wallet to open a sealed bid. Which bid there is to open, and which account may open it, are both facts about an address rather than about your sign-in.";
export const READING_COMMITMENT_SAY =
  "Reading the commitment this tender holds for your bid, which is what every candidate secret is checked against.";
export const NO_FILE_CHOSEN_SAY =
  "No file was read, so nothing was checked. Choose the JSON file this application downloaded when the bid was sealed.";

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

  /** This browser's record for the bid, read for whichever address the chain is being asked about. */
  const [record, setRecord] = useState<SavedBid | null>(null);
  /** A salt re-derived in this session. Never trusted: `revealPlan` recomputes it like the rest. */
  const [derived, setDerived] = useState<RevealSecret | null>(null);
  /** An uploaded reveal file, parsed. */
  const [file, setFile] = useState<RevealSecret | null>(null);
  /** What `getBid` answered, or `{ ok: false }` when it would not answer at all. */
  const [chainBid, setChainBid] = useState<CommitmentRead | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [message, setMessage] = useState<string>();
  const [revealedTx, setRevealedTx] = useState<Hex>();

  /**
   * Whose bid this is. The record's bidder before the file's before the connected wallet, which is
   * `revealSubject`'s decision and not this component's: an owner connected to re-derive a Safe's
   * secret must not make the surface read `getBid` about the owner and report the Safe's live bid
   * as absent.
   */
  const subject = revealSubject({ record, file }, address ?? null);

  // The record is read for the SUBJECT and not for the connected wallet, for the same reason: the
  // record keyed to the Safe is the one that holds the Safe's bid.
  useEffect(() => {
    setRecord(subject === null ? null : loadBid(chainId, rfqId, subject));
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
  /** The three candidates in the one order, each admitted only by the recompute against the chain. */
  const plan =
    target !== null && target.reveal
      ? revealPlan({
          registry,
          commitHash: target.commitHash,
          candidates: { record, derived, file },
        })
      : null;
  const use = plan?.use ?? null;
  /** Whether the connected account may SEND it, which is not whether a secret was found. */
  const sender = use === null ? null : mayRevealFrom(use.secret, address ?? null);
  /** Whether the connected account may DERIVE it again, and which address must. */
  const deriver = mayRederive(record, address ?? null);
  const wrongChain = isConnected && walletChain !== chainId;
  const busy = stage === "signing" || stage === "sending";

  /**
   * THE GATE. A candidate that opened the chain's commitment, and an account the registry will
   * accept as its sender. They are separate conditions because they fail separately: the right
   * secret from the wrong wallet is exactly as doomed as the wrong secret from the right one.
   */
  const canReveal =
    use !== null && sender?.may === true && isConnected && !wrongChain && !busy && stage !== "done";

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
    try {
      const txHash = await writeContractAsync({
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
      const receipt = await waitForTransactionReceipt(config, {
        hash: txHash,
        chainId: chainId as never,
      });
      if (receipt.status !== "success") throw new Error("the reveal transaction reverted");
      setRevealedTx(txHash);
      setMessage(undefined);
      setStage("done");
    } catch (e) {
      setMessage(describeTxError(e));
      setStage("failed");
    }
  }

  /**
   * Sign the same message again and keep what it produces — as a CANDIDATE and nothing more. It
   * goes into `revealPlan` like the file does and is admitted only if it recomputes to the
   * commitment the chain holds, because RFC 6979 determinism is not a guarantee.
   *
   * `deriveSecretOrRefusal` is the commit surface's own wrapper, reused rather than rewritten: it
   * recovers the signer from the signature so `derivedBy` stays a fact, and it turns a dismissed
   * wallet prompt into a sentence instead of an unhandled rejection.
   */
  async function derive() {
    if (record === null || !deriver.may) return;
    setMessage(undefined);
    setStage("signing");
    const again = await deriveSecretOrRefusal({
      kind: deriverKind(record),
      registry,
      chainId: record.chainId,
      rfqId: record.rfqId,
      bidder: record.bidder,
      signer: deriver.derivedBy,
      sign: (m) => signMessageAsync({ message: m, account: deriver.derivedBy }),
    });
    if ("refused" in again) {
      setMessage(again.say);
      setStage("idle");
      return;
    }
    setDerived({ ...record, salt: again.salt });
    setStage("idle");
  }

  /**
   * The uploaded file, read through `readRevealFile` and nowhere else. It parses the fields the
   * preimage needs, ignores anything it does not know — the artifact is going to grow — and never
   * reads the file's own commitment, which is the file's claim about itself rather than the chain's.
   */
  async function chooseFile(chosen: File | null | undefined) {
    if (!chosen) {
      setMessage(NO_FILE_CHOSEN_SAY);
      return;
    }
    const parsed = readRevealFile(await chosen.text());
    if (!parsed.ok) {
      setFile(null);
      setMessage(parsed.say);
      return;
    }
    setMessage(undefined);
    setFile(parsed.secret);
  }

  if (stage === "done" && revealedTx) {
    return (
      <div className="panel">
        <div className="head">
          Your bid<span className="hint">revealed</span>
        </div>
        <div className="note">
          <b>{REVEAL_SENT_SAY}</b>
          <br />
          <span className="mono-sm">{revealedTx}</span>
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
                    <b>{figures(use.secret)}</b>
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
                      <button className="btn" type="button" disabled={busy} onClick={() => void derive()}>
                        {stage === "signing" ? "Signing…" : "Sign the secret again"}
                      </button>
                      <span className="under-button">
                        This signs a message and sends no transaction. What it produces is checked
                        against the commitment before anything is offered.
                      </span>
                    </>
                  ) : (
                    <div className="note warn" role="alert">
                      {deriver.say}
                    </div>
                  )}
                </div>
              )}

              {use === null && (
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

              {message && (
                <div className="note warn" role="alert">
                  {stage === "failed" && <b>Nothing was revealed. </b>}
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
