"use client";

import type { BidderFactsRead } from "@/app/app/[org]/requests/[id]/bid/actions";
import { recordBidBindingAction } from "@/app/app/[org]/requests/[id]/bid/actions";
import { type SavedBid, downloadBid, saveBid } from "@/lib/bidStore";
import { chain } from "@/lib/chain";
import { signUsdcPermit } from "@/lib/permit";
import { describeTxError } from "@/lib/txError";
import { bidAuthority } from "@/lib/v2/bidAuthority";
import {
  COMMIT_STEPS,
  type CommitProgress,
  type TenderFacts,
  bidderPermits,
  deriveSecretOrRefusal,
  eligibilityForBidder,
  mayOfferTransaction,
  nextCommitStep,
  readDeliverySeconds,
  readPriceUnits,
} from "@/lib/v2/bidCommit";
import { buildSavedBid, randomSecret, secretPlanFor } from "@/lib/v2/bidSecret";
import { RFQRegistryAbi, USDC_ADDRESS } from "@sealedrfq/shared";
import { useCallback, useEffect, useState } from "react";
import { type Hex, erc20Abi, formatUnits } from "viem";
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
 * Place a bid: accept the terms, seal them with a price, keep the secret, and only then commit.
 *
 * THE ORDER IS THE FEATURE. It is stated and enforced in `lib/v2/bidCommit.ts`, which is where it
 * can be tested, and this component's only job on that front is to ask `mayOfferTransaction`
 * instead of deciding for itself:
 *
 *   accept the terms → compute the commitment → save it locally → DOWNLOAD THE FILE → transact
 *
 * The download is a GATE and not a warning. A sealed bid can only be revealed by re-supplying its
 * exact salt; `RFQRegistry` forfeits the deposit of a bid that was committed and never revealed, and
 * nothing in the contract gives it back. A warning is something a supplier clicks past at the one
 * moment they are most impatient, so there is no button to click past: until `downloadBid` has run,
 * the transaction is not offered at all.
 *
 * THE BIDDER IS THE CONNECTED WALLET, AND THIS COMPONENT IS WHERE THAT FACT LIVES. The address that
 * commits, holds the seat and pays the deposit is the one in the wallet, so the server cannot and
 * does not choose it: the page decides the half of `bidEligibility` that needs no address, this asks
 * `askAboutWallet` about the connected one, and `eligibilityForBidder` completes the decision here.
 * Until that answer arrives there is no verdict, and `bidderPermits` treats no verdict as a refusal.
 *
 * WHAT HAPPENS AFTER THE TRANSACTION, and why it is after. `recordBidBindingAction` writes down
 * which pack version the bid priced and which terms it accepted. If it fails, the bid exists with no
 * record of what it answered — `describeBinding`'s `absent`, which sub-project 1 already built an
 * honest sentence for — and a retry is offered that sends no transaction. Recording first would
 * leave bindings for bids that were never placed, and `bid_bindings` has no path to withdraw one.
 * This follows `PublishToArc.tsx`, which handles the same divergence for a publication.
 *
 * THE DEPOSIT IN ONE TRANSACTION WHERE THAT IS POSSIBLE. `commitFunctionFor` picks
 * `commitBidWithPermit` for an ordinary wallet, so an ERC-2612 signature replaces the approve.
 * A Safe cannot produce that signature, and `placeOpenBid` has no permit form at all, so both of
 * those set an allowance first and are told so before they start.
 *
 * AN OPEN BID SHOWS NO SECRET MACHINERY. `placeOpenBid` carries the price in the clear: there is no
 * salt, no local record, no file and no gate, because there is nothing to lose.
 */
type Stage =
  | "idle"
  | "sealing"
  | "approving"
  | "permit"
  | "sending"
  | "recording"
  | "done"
  | "unrecorded"
  | "failed";

export const SAFE_CANNOT_SIGN_SAY =
  "A company Safe cannot derive this secret: its signature is assembled from its owners' and is not the same twice, so the same message would not give the same secret twice. This bid takes a random secret instead, and the file you download is the only thing that can reveal it — keep it as your company's own copy.";
export const NO_PACK_TO_RECORD_SAY =
  "This tender has published no document pack, so there is no version for the bid to be recorded against. The commitment on chain is the whole of the bid.";
export const ALLOWANCE_FIRST_SAY =
  "This path cannot use a permit signature, so the deposit needs an allowance first: that is two transactions, an approval and then the bid.";
export const CONNECT_TO_BID_SAY =
  "Connect the wallet you are bidding from. The seat on this tender and the deposit belong to the address that commits, so what may be bid is decided about that address and not about your sign-in.";
export const CHECKING_WALLET_SAY =
  "Checking what your company has recorded about this wallet, and whether it may commit a bid.";

const usdc = (v: bigint) => `${formatUnits(v, 6)} USDC`;

export function CommitBid({
  requestId,
  rfqId,
  registry,
  chainId,
  mode,
  facts,
  askAboutWallet,
  deposit,
  deliveryWindow,
  terms,
  termsHash,
  manifestRoot,
  packOrdinal,
  tenderRoot,
  proposalHash,
}: {
  requestId: string;
  rfqId: number;
  registry: Hex;
  chainId: number;
  mode: "open" | "sealed";
  /** The half of the eligibility decision that needed no wallet, settled on the server. */
  facts: TenderFacts;
  /** `bidderFactsAction`, bound to this tender's id by the page. */
  askAboutWallet: (address: string) => Promise<BidderFactsRead>;
  /** The deposit each bid posts, as a decimal string of USDC's six-decimal units. */
  deposit: string;
  deliveryWindow: number;
  terms: string;
  termsHash: Hex;
  /** The newest published pack version's root, or null for a tender with no pack. */
  manifestRoot: Hex | null;
  packOrdinal: number | null;
  /** The root the tender itself committed to on chain, shown beside the pack's. */
  tenderRoot: Hex;
  proposalHash: Hex;
}) {
  const config = useConfig();
  const { address, isConnected, chainId: walletChain } = useAccount();
  const { connect, connectors } = useConnect();
  const { switchChain } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const { signMessageAsync } = useSignMessage();

  const [about, setAbout] = useState<BidderFactsRead | null>(null);
  const [asking, setAsking] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [price, setPrice] = useState("");
  const [days, setDays] = useState(String(Math.max(1, Math.floor(deliveryWindow / 86_400))));
  const [saved, setSaved] = useState<SavedBid | null>(null);
  const [fileDownloaded, setFileDownloaded] = useState(false);
  const [stage, setStage] = useState<Stage>("idle");
  const [message, setMessage] = useState<string>();
  const [committed, setCommitted] = useState<{ txHash: Hex }>();
  const [mountedAt] = useState(() => Date.now());

  /**
   * Asked about the CONNECTED address, and asked again whenever it changes.
   *
   * A bidder who switches accounts in their wallet has changed every one of the four facts this
   * answers, so the previous answer is cleared rather than left to look current — the one that would
   * matter is `seatHolder`, and a stale "this-wallet" against a wallet nobody linked is the sentence
   * that sends a supplier to commit from an address that cannot hold the seat.
   */
  const ask = useCallback(async () => {
    if (!address) {
      setAbout(null);
      return;
    }
    setAsking(true);
    setAbout(null);
    setAbout(await askAboutWallet(address));
    setAsking(false);
  }, [address, askAboutWallet]);

  useEffect(() => {
    void ask();
  }, [ask]);

  const sealed = mode === "sealed";
  const depositUnits = BigInt(deposit);
  const priceRead = readPriceUnits(price);
  const deliveryRead = readDeliverySeconds(days, deliveryWindow);
  const priceUnits = "units" in priceRead ? priceRead.units : null;
  const deliverySeconds = "seconds" in deliveryRead ? deliveryRead.seconds : null;

  // The whole decision, or null while no wallet has been asked about. `bidderPermits` turns null
  // into a refusal; nothing below treats it as a pass.
  const bidderVerdict = about?.ok ? eligibilityForBidder(facts, about.facts) : null;
  const kind = about?.ok && about.facts.bidderWalletKind === "contract" ? "contract" : "eoa";
  const nominated = about?.ok ? about.nominated : [];
  const nowMs = about?.ok ? about.nowMs : mountedAt;

  /**
   * The band check, with the price that now exists.
   *
   * The server already refused a wallet nobody nominated and a company whose nominations have all
   * lapsed; those need no price. This is the other half, and it is asked here because the price is
   * typed after that answer came back.
   *
   * `now` is the SERVER's clock plus however long since it answered. The device's clock is a
   * stopwatch and not a source, the way `PublishToArc` treats chain time: a machine whose clock is
   * days behind would otherwise treat an expired nomination as live.
   */
  const authority =
    priceUnits === null || !address
      ? { may: true as const }
      : bidAuthority({
          nominated,
          bidder: address,
          priceUnits,
          currency: "USDC",
          now: new Date(nowMs + Math.max(0, Date.now() - mountedAt)),
        });

  const progress: CommitProgress = {
    termsAccepted,
    commitment: saved === null ? null : saved.commitHash,
    savedLocally: saved !== null,
    fileDownloaded,
  };
  const step = nextCommitStep(mode, progress);
  const stepSay = COMMIT_STEPS.find((s) => s.step === step)?.say;
  const wrongChain = isConnected && walletChain !== chainId;
  const busy =
    stage === "sealing" ||
    stage === "approving" ||
    stage === "permit" ||
    stage === "sending" ||
    stage === "recording";

  /**
   * THE GATE. Everything the transaction needs, and the download among it. `mayOfferTransaction` is
   * the authority on the order and `bidderPermits` on the wallet; the rest of this expression is
   * about this moment — the right chain, a readable price and a nomination that covers it.
   */
  const canSend =
    mayOfferTransaction(mode, progress) &&
    bidderPermits(bidderVerdict) &&
    authority.may &&
    priceUnits !== null &&
    deliverySeconds !== null &&
    isConnected &&
    !wrongChain &&
    !busy;

  /** Compute the commitment, keep it, and nothing else. No transaction is sent from here. */
  async function seal(source: "signature" | "random") {
    if (!address || priceUnits === null || deliverySeconds === null) return;
    setMessage(undefined);
    setStage("sealing");
    const plan = secretPlanFor(kind);
    // A Safe's own signature is assembled from its owners' and is not the same twice, so the message
    // is signed by an ordinary wallet while the Safe stays the bidder. Being connected as the Safe
    // is therefore the one state this path cannot serve.
    if (plan.signer === "separate" && source === "signature") {
      setMessage(SAFE_CANNOT_SIGN_SAY);
      setStage("idle");
      return;
    }
    let secret: Parameters<typeof buildSavedBid>[0]["secret"];
    if (source === "random") {
      secret = randomSecret();
    } else {
      const derived = await deriveSecretOrRefusal({
        kind,
        registry,
        chainId,
        rfqId,
        bidder: address,
        signer: address,
        // A wallet prompt the bidder dismisses throws rather than refusing; the wrapper turns it
        // into a sentence so an ordinary act does not arrive as an unhandled rejection.
        sign: (m) => signMessageAsync({ message: m, account: address }),
      });
      if ("refused" in derived) {
        setMessage(derived.say);
        setStage("idle");
        return;
      }
      secret = derived;
    }
    const bid = buildSavedBid({
      registry,
      chainId,
      rfqId,
      bidder: address,
      price: priceUnits,
      deliverySeconds,
      proposalHash,
      secret,
    });
    saveBid(bid);
    setSaved(bid);
    setFileDownloaded(false);
    setStage("idle");
  }

  /** The second recovery of the salt, and the gate the transaction is behind. */
  function take() {
    if (saved === null) return;
    downloadBid(saved);
    setFileDownloaded(true);
  }

  async function send() {
    if (!address || priceUnits === null || deliverySeconds === null) return;
    // A sealed bid has no transaction without its commitment. `mayOfferTransaction` has already
    // refused the button; this is the same statement at the type level, so nothing below can reach
    // the registry with a commitment that was never computed.
    const commitment = saved === null ? null : saved.commitHash;
    if (sealed && commitment === null) return;
    setMessage(undefined);
    try {
      // Asked again at the last moment, because the server's verdict was reached before the price
      // existed and this is the call that spends the deposit.
      const allowed = bidAuthority({
        nominated,
        bidder: address,
        priceUnits,
        currency: "USDC",
        now: new Date(nowMs + Math.max(0, Date.now() - mountedAt)),
      });
      if (!allowed.may) {
        setMessage(allowed.say);
        setStage("failed");
        return;
      }

      let txHash: Hex;
      if (!sealed) {
        await allow();
        setStage("sending");
        txHash = await writeContractAsync({
          address: registry,
          abi: RFQRegistryAbi,
          functionName: "placeOpenBid",
          args: [BigInt(rfqId), priceUnits, deliverySeconds, proposalHash],
          chainId: chainId as never,
        });
      } else if (commitment === null) {
        return;
      } else if (kind === "contract") {
        await allow();
        setStage("sending");
        txHash = await writeContractAsync({
          address: registry,
          abi: RFQRegistryAbi,
          functionName: "commitBid",
          args: [BigInt(rfqId), commitment],
          chainId: chainId as never,
        });
      } else {
        setStage("permit");
        const permit = await signUsdcPermit(config, {
          owner: address,
          spender: registry,
          value: depositUnits,
          chainId,
        });
        setStage("sending");
        txHash = await writeContractAsync({
          address: registry,
          abi: RFQRegistryAbi,
          functionName: "commitBidWithPermit",
          args: [BigInt(rfqId), commitment, permit.deadline, permit.v, permit.r, permit.s],
          chainId: chainId as never,
        });
      }

      const receipt = await waitForTransactionReceipt(config, {
        hash: txHash,
        chainId: chainId as never,
      });
      if (receipt.status !== "success") throw new Error("the transaction reverted");
      setCommitted({ txHash });
      await record(txHash);
    } catch (e) {
      setMessage(describeTxError(e));
      setStage("failed");
    }
  }

  /** An allowance for the deposit, for the two paths with no permit form. */
  async function allow() {
    if (!address) return;
    const current = await readContract(config, {
      address: USDC_ADDRESS,
      abi: erc20Abi,
      functionName: "allowance",
      args: [address, registry],
      chainId: chainId as never,
    });
    if ((current as bigint) >= depositUnits) return;
    setStage("approving");
    const approval = await writeContractAsync({
      address: USDC_ADDRESS,
      abi: erc20Abi,
      functionName: "approve",
      args: [registry, depositUnits],
      chainId: chainId as never,
    });
    await waitForTransactionReceipt(config, { hash: approval, chainId: chainId as never });
  }

  /**
   * Step six, after the chain. It sends no transaction and spends nothing: it writes down which pack
   * version the bid priced and which terms it accepted, and a second attempt is refused by the
   * primary key rather than written twice.
   */
  async function record(txHash: Hex) {
    if (manifestRoot === null) {
      setMessage(NO_PACK_TO_RECORD_SAY);
      setStage("done");
      return;
    }
    setStage("recording");
    const recorded = await recordBidBindingAction(requestId, {
      manifestRoot,
      termsHash,
      commitTx: txHash,
    });
    if (!recorded.ok) {
      setMessage(recorded.say);
      setStage("unrecorded");
      return;
    }
    setMessage(undefined);
    setStage("done");
  }

  if (stage === "done" && committed) {
    return (
      <div className="panel">
        <div className="head">
          Your bid<span className="hint">committed</span>
        </div>
        <div className="note">
          <b>{sealed ? "Committed and sealed." : "Placed."}</b> The deposit of {usdc(depositUnits)}{" "}
          has left your wallet.
          <br />
          <span className="mono-sm">{committed.txHash}</span>
        </div>
        {message && <div className="note warn">{message}</div>}
        {sealed && (
          <div className="note warn">
            <b>Keep the reveal file.</b> This bid can only be revealed by re-supplying its exact
            secret, and a sealed bid that is never revealed forfeits its deposit to the buyer.
          </div>
        )}
      </div>
    );
  }

  if (stage === "unrecorded" && committed) {
    return (
      <div className="panel">
        <div className="head">
          Your bid<span className="hint">committed, not recorded</span>
        </div>
        <div className="note warn" role="alert">
          <b>Committed, but what it answered was not written down.</b> The transaction succeeded, so
          the deposit has been taken and the bid exists — this is not a failure to bid. What failed
          is this workspace recording which document version you priced and which terms you
          accepted: {message}
          <br />
          <span className="mono-sm">{committed.txHash}</span>
          <br />
          Until it is recorded, the buyer's opening view will say your bid's version is unknown and
          ask you to confirm which one you priced.
        </div>
        <div className="panel-body">
          <button
            className="btn-primary"
            type="button"
            disabled={busy}
            onClick={() => void record(committed.txHash)}
          >
            {busy ? "Recording…" : "Record it now"}
          </button>
          <span className="under-button">
            This sends no transaction and spends nothing: it only writes down what the bid answered.
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="grid">
      <div className="col">
        <div className="panel">
          <div className="head">
            Terms of this tender<span className="hint">accepting is a condition of bidding</span>
          </div>
          <div className="note">
            Generated from the figures the escrow contract was created with, so the clauses and the
            contract describe one arrangement rather than two. The hash of what you accept is
            recorded beside the document version you priced.
          </div>
          <pre className="terms">{terms}</pre>
          <div className="panel-body">
            <label className="field full" htmlFor="accept">
              <input
                id="accept"
                type="checkbox"
                checked={termsAccepted}
                onChange={(e) => setTermsAccepted(e.target.checked)}
              />{" "}
              I accept these terms on behalf of my company
            </label>
            <span className="under-button">
              Terms hash <span className="mono-sm">{termsHash}</span>
            </span>
          </div>
        </div>
      </div>

      <div className="right">
        <div className="panel">
          <div className="head">
            {sealed ? "Seal a bid" : "Place a bid"}
            <span className="hint">RFQ {rfqId}</span>
          </div>

          {!isConnected ? (
            <>
              <div className="note">{CONNECT_TO_BID_SAY}</div>
              <div className="panel-body">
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
            </>
          ) : asking || about === null ? (
            <div className="note">{CHECKING_WALLET_SAY}</div>
          ) : !about.ok ? (
            <>
              <div className="note warn" role="alert">
                {about.say}
              </div>
              <div className="panel-body">
                <button className="btn" type="button" onClick={() => void ask()}>
                  Check this wallet again
                </button>
              </div>
            </>
          ) : bidderVerdict && !bidderVerdict.can ? (
            <div className="note warn" role="alert">
              {bidderVerdict.say}
            </div>
          ) : (
            <>
              {bidderVerdict?.warnings.map((w) => (
                <div className="note warn" key={w}>
                  {w}
                </div>
              ))}

              {stepSay && <div className="note">{stepSay}</div>}

              <div className="form panel-body">
                <div className="field">
                  <label htmlFor="price">Your price (USDC)</label>
                  <input
                    id="price"
                    value={price}
                    inputMode="decimal"
                    placeholder="12.500000"
                    onChange={(e) => setPrice(e.target.value)}
                  />
                  <span className="field-hint">
                    Six decimal places. This is the figure the commitment hides until you reveal.
                  </span>
                </div>
                <div className="field">
                  <label htmlFor="days">Delivery (days)</label>
                  <input
                    id="days"
                    value={days}
                    inputMode="numeric"
                    onChange={(e) => setDays(e.target.value)}
                  />
                  <span className="field-hint">
                    The tender's own window is {Math.floor(deliveryWindow / 86_400)} days, and the
                    contract refuses a bid that exceeds it.
                  </span>
                </div>
              </div>

              {price !== "" && "refused" in priceRead && (
                <div className="note warn" role="alert">
                  {priceRead.say}
                </div>
              )}
              {"refused" in deliveryRead && (
                <div className="note warn" role="alert">
                  {deliveryRead.say}
                </div>
              )}
              {!authority.may && (
                <div className="note warn" role="alert">
                  {authority.say}
                </div>
              )}

              <div className="kv">
                <span>Bidding from</span>
                <b className="mono-sm">{address}</b>
              </div>
              <div className="kv">
                <span>Deposit you will post</span>
                <b>{usdc(depositUnits)}</b>
              </div>
              <div className="kv">
                <span>Priced against pack version</span>
                <b>{packOrdinal === null ? "no pack published" : packOrdinal}</b>
              </div>
              <div className="kv">
                <span>That version's root</span>
                <b className="mono-sm">{manifestRoot ?? "—"}</b>
              </div>
              <div className="kv">
                <span>The root this tender committed to</span>
                <b className="mono-sm">{tenderRoot}</b>
              </div>
              <div className="kv">
                <span>Proposal hash the bid binds</span>
                <b className="mono-sm">{proposalHash}</b>
              </div>

              {sealed && (
                <div className="panel-body">
                  <div className="note">
                    {kind === "contract" ? SAFE_CANNOT_SIGN_SAY : secretPlanFor(kind).say}
                  </div>
                  <div className="button-row">
                    {kind === "eoa" && (
                      <button
                        className="btn"
                        type="button"
                        disabled={
                          busy || !termsAccepted || priceUnits === null || deliverySeconds === null
                        }
                        onClick={() => void seal("signature")}
                      >
                        {stage === "sealing" ? "Sealing…" : "Sign the secret and seal this bid"}
                      </button>
                    )}
                    <button
                      className="btn"
                      type="button"
                      disabled={
                        busy || !termsAccepted || priceUnits === null || deliverySeconds === null
                      }
                      onClick={() => void seal("random")}
                    >
                      {kind === "contract" ? "Seal this bid" : "Use a random secret instead"}
                    </button>
                  </div>
                  <span className="under-button">
                    {kind === "contract"
                      ? "A Safe's secret exists only in this browser and in the file you download, so the file is the whole of the recovery."
                      : "A signed secret can be regenerated from the same wallet; a random one exists only in this browser and in the file you download. Either way the file is the recovery that survives this device."}
                  </span>
                </div>
              )}

              {sealed && saved !== null && (
                <div className="panel-body">
                  <div className="kv">
                    <span>Commitment</span>
                    <b className="mono-sm">{saved.commitHash}</b>
                  </div>
                  <button className="btn-primary" type="button" onClick={take}>
                    {fileDownloaded ? "Download the reveal file again" : "Download the reveal file"}
                  </button>
                  <span className="under-button">
                    {fileDownloaded
                      ? "Downloaded. The transaction is offered below."
                      : "The transaction is not offered until this file has been downloaded. A sealed bid can only be revealed with its exact secret, and a bid that is never revealed forfeits its deposit."}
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
                    disabled={!canSend}
                    onClick={() => void send()}
                  >
                    {stage === "permit" && "Sign the permit in your wallet…"}
                    {stage === "approving" && "Approving the deposit…"}
                    {stage === "sending" && "Committing on chain…"}
                    {stage === "recording" && "Recording what it answered…"}
                    {(stage === "idle" || stage === "failed" || stage === "sealing") &&
                      (sealed
                        ? `Commit this bid and post ${usdc(depositUnits)}`
                        : `Place this bid and post ${usdc(depositUnits)}`)}
                  </button>
                )}
                <span className="under-button">
                  Your wallet signs. Nothing is committed until you approve it there, and this
                  application never holds a key.
                </span>
              </div>

              {(!sealed || kind === "contract") && (
                <div className="note">{ALLOWANCE_FIRST_SAY}</div>
              )}
              {stage === "failed" && (
                <div className="note warn" role="alert">
                  <b>Nothing was committed.</b> {message}
                </div>
              )}
              {stage !== "failed" && message && (
                <div className="note warn" role="alert">
                  {message}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
