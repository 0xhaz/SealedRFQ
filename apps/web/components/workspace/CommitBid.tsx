"use client";

import type { BidderFactsRead } from "@/app/app/[org]/requests/[id]/bid/actions";
import { recordBidBindingAction } from "@/app/app/[org]/requests/[id]/bid/actions";
import { type SavedBid, downloadBid, loadBid, saveBid } from "@/lib/bidStore";
import { chain } from "@/lib/chain";
import { signUsdcPermit } from "@/lib/permit";
import { describeTxError } from "@/lib/txError";
import { bidAuthority } from "@/lib/v2/bidAuthority";
import {
  COMMIT_STEPS,
  type CommitProgress,
  DISCARD_SEAL_SAY,
  DOWNLOAD_FAILED_SAY,
  EXISTING_SEAL_SAY,
  RECORD_UNREACHABLE_SAY,
  SEAL_COMMITTED_SAY,
  SEAL_MISMATCH_SAY,
  type TenderFacts,
  bidderPermits,
  commitFunctionFor,
  deriveSecretOrRefusal,
  eligibilityForBidder,
  mayOfferTransaction,
  nextCommitStep,
  readDeliverySeconds,
  readPriceUnits,
  sealMatches,
  serverNow,
} from "@/lib/v2/bidCommit";
import { type BidAnswered, bidReceipt } from "@/lib/v2/bidReceipt";
import { buildSavedBid, randomSecret, secretPlanFor } from "@/lib/v2/bidSecret";
import { RFQRegistryAbi, USDC_ADDRESS } from "@sealedrfq/shared";
import { useCallback, useEffect, useRef, useState } from "react";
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
 *
 * A COMMITMENT IS PINNED TO THE BID IT WAS SEALED FOR, and that is `sealMatches`, asked twice. The
 * commitment bakes in the address, the price and the delivery time, and `revealBid` recomputes the
 * preimage over `msg.sender` — so a bid sealed by one account and committed from another can never
 * be revealed and its deposit can never be recovered. Switching accounts therefore clears the seal
 * AND the gate, the price and delivery are frozen behind a commitment, and `send()` re-asks the
 * invariant rather than trusting a disabled button.
 *
 * THE FILE IS THE RECEIPT, AND IT IS THE SAME FILE AFTERWARDS. `bidReceipt` adds the sealing time,
 * the registry, the pack version's root and the terms hash BESIDE the reveal file's own fields, so
 * there is one download and not two — a supplier asked to keep two files keeps neither. It is a
 * pure function of the record and those facts, which is what lets the panels that stand after the
 * commitment offer the same bytes again rather than a second, differently-worded document. There is
 * no transaction hash in it and there never will be: the gate requires the file on disk before the
 * transaction exists.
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
  | "unconfirmed"
  | "failed";

export const SAFE_CANNOT_SIGN_SAY =
  "A company Safe cannot derive this secret: its signature is assembled from its owners' and is not the same twice, so the same message would not give the same secret twice. This bid takes a random secret instead. This browser holds a copy of it, but that copy dies with the browser — the file you download is the only one that outlives this device, so keep it as your company's own copy.";
export const NO_PACK_TO_RECORD_SAY =
  "This tender has published no document pack, so there is no version for the bid to be recorded against. The commitment on chain is the whole of the bid.";
export const ALLOWANCE_FIRST_SAY =
  "This path cannot use a permit signature, so the deposit needs an allowance first: that is two transactions, an approval and then the bid.";
export const CONNECT_TO_BID_SAY =
  "Connect the wallet you are bidding from. The seat on this tender and the deposit belong to the address that commits, so what may be bid is decided about that address and not about your sign-in.";
export const CHECKING_WALLET_SAY =
  "Checking what your company has recorded about this wallet, and whether it may commit a bid.";
export const SAME_FILE_AGAIN_SAY =
  "The same file, byte for byte: this writes out the receipt you downloaded before committing, from the record this browser still holds. It sends no transaction and spends nothing.";
/**
 * THE SENTENCE FOR A TRANSACTION THAT EXISTS AND WHOSE FATE THIS PAGE DOES NOT KNOW.
 *
 * `setSent` is called before the receipt is waited for, because from that moment a commitment may
 * exist whatever this client learns next. Until this sentence there was nothing that SAID so: the
 * receipt read failing landed in the same catch as a reverted transaction, and the panel asserted
 * "Nothing was committed." over a hash the page was holding. A bidder who read that and stopped
 * forfeited the deposit at the reveal deadline.
 *
 * It states BOTH outcomes and claims neither, which is what `REVEAL_UNCONFIRMED_SAY` does for the
 * same situation on the reveal surface. It names the risk to the secret as a FACT rather than as an
 * instruction, because this panel has no seal control to warn anyone off: a bidder who reloads gets
 * one, and what they need to know is what it would cost, not which button to avoid.
 */
export const COMMIT_UNCONFIRMED_SAY =
  "Your wallet submitted this transaction and returned its hash, so that transaction exists — what failed is this page reading its receipt. Until the chain is asked again this page cannot say what became of it. If it landed, the deposit has been taken and the commitment is live, and a sealed bid that is never revealed forfeits that deposit to the buyer. If it did not, nothing has been committed and nothing has been spent. Either way this browser's copy of the secret and the file you downloaded are what can reveal the bid, and sealing this bid again would replace that copy.";
/**
 * And the sentence for the outcome this page DID establish. Separate from the one above on purpose:
 * conflating a receipt that came back reverted with a receipt that could not be read would make one
 * of the two sentences false every time it was shown, which is the defect this branch keeps finding.
 */
export const COMMIT_REVERTED_SAY =
  "The transaction was mined and reverted, so nothing was committed: the registry holds no commitment from this bid and the deposit was not taken. The gas it cost is spent. Your seal is unchanged and the secret this browser holds is still the secret for it.";
/**
 * N-2. THE SAME TWO FACTS FOR AN OPEN BID, WHICH HAS NO SECRET AND NOTHING TO REVEAL.
 *
 * `placeOpenBid` carries the price in the clear and `SealedBid.placeOpenBid` sets `revealed = true`,
 * so for an open bid there is no commitment, no salt, no file and no reveal deadline — and no seal
 * control anywhere on this surface, because the seal block is `{sealed && …}` and `fileAgain()`
 * returns null. Both of the sentences above are therefore wrong here in the two ways this branch
 * keeps finding: one names a control that does not exist, the other states something false. Every
 * neighbouring panel branches on `sealed`; these now do too, rather than reaching for one sentence
 * true of both modes — which is the mistake that produced the three-state split in the first place.
 */
export const OPEN_UNCONFIRMED_SAY =
  "Your wallet submitted this transaction and returned its hash, so that transaction exists — what failed is this page reading its receipt. Until the chain is asked again this page cannot say what became of it. If it landed, the deposit has been taken and your price and delivery time are on the registry in the clear, where the buyer can already see them. If it did not, nothing has been placed and nothing has been spent. An open bid keeps no secret and needs no reveal, so there is nothing to lose here but the answer.";
export const OPEN_REVERTED_SAY =
  "The transaction was mined and reverted, so nothing was placed: the registry holds no bid from this address and the deposit was not taken. The gas it cost is spent. An open bid keeps no secret, so the price and the delivery time above are the whole of what placing it again needs.";
/**
 * N-1. WHY `describeTxError` IS NOT REUSED FOR A RECEIPT THIS PAGE COULD NOT READ.
 *
 * It was, for one commit, and it put the F-1 defect straight back onto the F-1 panel: a receipt
 * timeout, an HTTP transport failure and a 429 all three come back as "Could not reach an Arc node,
 * so nothing was submitted", which asserts the one thing this state cannot claim — two lines under
 * the sentence saying the deposit may be live. Every network branch of that helper ends in a claim
 * about SUBMISSION, and submission is exactly what already happened here: the wallet returned a
 * hash. So this state gets its own sentence, which describes the failure to READ and says nothing
 * at all about what the transaction did.
 */
export const RECEIPT_UNREADABLE_SAY =
  "What failed is reading this transaction's receipt — a timeout, a dropped connection, or a node that would not answer. That is a statement about this page's reading and not about the transaction: it was already submitted and its hash is above. Reading the chain again is what settles what became of it.";
export const RECHECK_SENDS_NOTHING_SAY =
  "Reading the chain again sends no transaction and spends nothing: it asks the registry what became of the hash above. If it landed, this also writes down which document version you priced and which terms you accepted.";
export const RECORD_SENDS_NOTHING_SAY =
  "This sends no transaction and spends nothing: it only writes down what the bid answered.";

const usdc = (v: bigint) => `${formatUnits(v, 6)} USDC`;

/**
 * What a saved bid was sealed for, in words. Defensive about the price because the record comes
 * back out of this browser's own storage, where a hand-edited or truncated value is possible and
 * must not take the panel that explains the record down with it.
 */
function sealedFigures(bid: SavedBid): string {
  let price: string;
  try {
    price = usdc(BigInt(bid.price));
  } catch {
    price = `${bid.price} (unreadable)`;
  }
  return `${price} · ${Math.round(bid.deliverySeconds / 86_400)} days to deliver`;
}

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
  /**
   * The hash, from the moment the wallet returns it — BEFORE the receipt is waited for.
   *
   * `committed` means a receipt came back successful. That is a later and strictly stronger fact,
   * and keying the discard control off it left a window: a transaction that is mined while the
   * receipt wait throws (an RPC timeout, a dropped connection) leaves `committed` undefined, the
   * panel saying "Nothing was committed." over a live commitment, and the discard button drawn
   * above it. `sent` is the fact the control actually cares about, and it is what the constants
   * beside it have said all along.
   */
  const [sent, setSent] = useState<Hex>();
  /** The DEVICE's clock when the server's answer landed, which is what its `nowMs` is offset from. */
  const [answeredAt, setAnsweredAt] = useState<number | null>(null);
  /** A bid this browser already holds for this tender and this wallet; see the panel below. */
  const [existing, setExisting] = useState<SavedBid | null>(null);
  /**
   * Why the file was not written out again, on the panels that stand after the commitment.
   *
   * ITS OWN SLOT AND NOT `message`. On the `unrecorded` panel `message` is the reason the binding
   * was not recorded, which the panel reads out inside a sentence about a bid that exists and a
   * deposit that is gone; on `done` it may be `NO_PACK_TO_RECORD_SAY`. Either way it is a true
   * statement about the bid, and a failed re-download must not erase it to report itself.
   */
  const [reoffered, setReoffered] = useState<string>();
  /** Whether a re-read of the lost transaction's receipt is in flight. */
  const [rechecking, setRechecking] = useState(false);
  /** Two fast account switches must not leave the answer about one address beside another. */
  const askToken = useRef(0);

  /**
   * Asked about the CONNECTED address, and asked again whenever it changes.
   *
   * A bidder who switches accounts in their wallet has changed every one of the four facts this
   * answers, so the previous answer is cleared rather than left to look current — the one that would
   * matter is `seatHolder`, and a stale "this-wallet" against a wallet nobody linked is the sentence
   * that sends a supplier to commit from an address that cannot hold the seat.
   *
   * AND IT CLEARS THE SEAL, which is the half that could cost a deposit. The commitment binds the
   * address that sealed it, so a seal belonging to the previous account is not a seal for this one:
   * leaving it on screen would show a stale commitment, a live download gate and a "Download the
   * reveal file again" button for a bid this wallet cannot reveal. `sealMatches` is the invariant
   * that holds even if this clearing is ever lost.
   */
  const ask = useCallback(async () => {
    const token = ++askToken.current;
    setAbout(null);
    setAnsweredAt(null);
    setSaved(null);
    setFileDownloaded(false);
    if (!address) return;
    setAsking(true);
    const answer = await askAboutWallet(address);
    // An answer about an address that is no longer connected is dropped: the request that replaced
    // this one owns the state, including turning `asking` off.
    if (token !== askToken.current) return;
    setAbout(answer);
    setAnsweredAt(Date.now());
    setAsking(false);
  }, [address, askAboutWallet]);

  useEffect(() => {
    void ask();
  }, [ask]);

  /**
   * The bid this browser already holds, read BEFORE another is offered.
   *
   * `saveBid` is keyed by chain, tender and bidder, so sealing again overwrites the record of a bid
   * that may already be committed — and with a different salt, which destroys one of that bid's two
   * recoveries while the commitment stays on chain. So the record is read on mount and said out
   * loud, with what it was sealed for, before anything offers to replace it.
   */
  useEffect(() => {
    if (!address) {
      setExisting(null);
      return;
    }
    setExisting(loadBid(chainId, rfqId, address));
  }, [address, chainId, rfqId]);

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

  /**
   * The clock the nomination's expiry is read against: the SERVER's instant, carried forward by
   * however long the device says has passed SINCE THE SERVER ANSWERED.
   *
   * The device's clock is a stopwatch and not a source, the way `PublishToArc` treats chain time: a
   * machine whose clock is days behind would otherwise treat an expired nomination as live. But the
   * stopwatch starts when the answer landed, not when the page was opened — those are different
   * instants, and the gap is however long the bidder spent reading the terms before connecting.
   */
  const answer = about?.ok && answeredAt !== null ? { nowMs: about.nowMs, answeredAt } : null;
  const clock = () => serverNow(answer, Date.now());

  /**
   * The band check, with the price that now exists.
   *
   * The server already refused a wallet nobody nominated and a company whose nominations have all
   * lapsed; those need no price. This is the other half, and it is asked here because the price is
   * typed after that answer came back.
   */
  const authority =
    priceUnits === null || !address
      ? { may: true as const }
      : bidAuthority({
          nominated,
          bidder: address,
          priceUnits,
          currency: "USDC",
          now: clock(),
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

  /** Which registry function this bid goes through, and whether a permit signature is part of it. */
  const route = commitFunctionFor({ mode, kind });

  /**
   * Whether the commitment that exists is the commitment for the bid on screen.
   *
   * An open bid seals nothing, so there is nothing to pin. A sealed one is pinned to all four
   * figures of its preimage, and `sealMatches` refuses a null record, so this is false for a sealed
   * bid that has not been sealed yet — which `mayOfferTransaction` has already refused anyway.
   */
  const sealIsForThisBid =
    !sealed ||
    (address !== undefined &&
      priceUnits !== null &&
      deliverySeconds !== null &&
      sealMatches(saved, {
        registry,
        chainId,
        rfqId,
        bidder: address,
        priceUnits,
        deliverySeconds,
        proposalHash,
      }));

  /**
   * THE GATE. Everything the transaction needs, and the download among it. `mayOfferTransaction` is
   * the authority on the order, `bidderPermits` on the wallet and `sealMatches` on the preimage; the
   * rest of this expression is about this moment — the right chain, a readable price and a
   * nomination that covers it.
   */
  const canSend =
    mayOfferTransaction(mode, progress) &&
    bidderPermits(bidderVerdict) &&
    sealIsForThisBid &&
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
    setExisting(bid);
    setFileDownloaded(false);
    setStage("idle");
  }

  /**
   * The second recovery of the salt, and the gate the transaction is behind.
   *
   * `downloadBid` throws rather than reporting a download that did not happen, and the gate stays
   * shut when it does: a browser that blocks the click would otherwise satisfy the one condition
   * this surface exists to enforce with no file anywhere.
   */
  function take() {
    if (saved === null) return;
    const failed = writeReceipt(saved, { manifestRoot, termsHash });
    setMessage(failed ?? undefined);
    // The gate opens on a download that HAPPENED, which is the answer and not the call.
    setFileDownloaded(failed === null);
  }

  /**
   * The file for the bid this browser already held, written out again. It opens no gate — a bid
   * sealed in an earlier visit is not this visit's commitment — and it sends nothing.
   *
   * IT STATES NEITHER THE ROOT NOR THE TERMS HASH. This record was sealed against whatever was
   * published then; a pack amended since, or terms regenerated since, would put a value in the
   * file that this bid never answered. Null says the file does not state it, which is true.
   */
  function takeExisting() {
    if (existing === null) return;
    setMessage(writeReceipt(existing, { manifestRoot: null, termsHash: null }) ?? undefined);
  }

  /**
   * The same bytes again, from the panels that stand after the commitment. `bidReceipt` is pure
   * over the record and these two facts, and the record is frozen once the commitment was sent, so
   * this is the file the bidder already has and not a second document that could disagree with it.
   */
  function takeAgain() {
    if (saved === null) return;
    setReoffered(writeReceipt(saved, { manifestRoot, termsHash }) ?? undefined);
  }

  /**
   * The way out of a seal at the wrong price. It clears the local record and the gate together,
   * which puts the surface back at "compute the commitment" with the fields editable again.
   *
   * REFUSED ONCE THE COMMITMENT HAS BEEN SENT, in the function and not only in the render: after
   * the transaction this record is one of the two things that can reveal the bid, and clearing it
   * is the harm F10 exists to prevent. A button that is not drawn is a rendering decision, and this
   * is the same reasoning `send()` applies to its own guards.
   */
  function discardSeal() {
    if (committed || sent) return;
    setSaved(null);
    setFileDownloaded(false);
    setMessage(undefined);
    setStage("idle");
  }

  /**
   * The artifact, written out: the receipt AND the reveal file, one download and not two.
   *
   * IT RETURNS THE SENTENCE RATHER THAN SETTING IT. `downloadBid` throws rather than reporting a
   * download that did not happen, and the three callers put that sentence in two different slots —
   * the gate's own `message`, and `reoffered` on the panels that stand beside a commitment already
   * on chain, where overwriting `message` would erase the reason the bid was not recorded. So the
   * failure travels back as a value and each caller places it, which is also the one place the
   * throw is caught at all.
   */
  function writeReceipt(bid: SavedBid, answered: BidAnswered): string | null {
    try {
      downloadBid(bidReceipt({ bid, registry, ...answered }));
      return null;
    } catch (e) {
      console.error("the reveal file was not downloaded", e);
      return DOWNLOAD_FAILED_SAY;
    }
  }

  async function send() {
    if (!address || priceUnits === null || deliverySeconds === null) return;
    // The gate itself, re-asserted. `canSend` disables the button, but a disabled button is a
    // rendering decision and this is the call that spends the deposit.
    if (!mayOfferTransaction(mode, progress)) return;
    // A sealed bid has no transaction without its commitment. `mayOfferTransaction` has already
    // refused the button; this is the same statement at the type level, so nothing below can reach
    // the registry with a commitment that was never computed.
    const commitment = saved === null ? null : saved.commitHash;
    if (sealed && commitment === null) return;
    // THE PREIMAGE INVARIANT. Nothing below may send a commitment computed for another address,
    // another price or another delivery time: it could never be revealed and the deposit could
    // never be recovered.
    if (
      sealed &&
      !sealMatches(saved, {
        registry,
        chainId,
        rfqId,
        bidder: address,
        priceUnits,
        deliverySeconds,
        proposalHash,
      })
    ) {
      setMessage(SEAL_MISMATCH_SAY);
      setStage("failed");
      return;
    }
    setMessage(undefined);
    let txHash: Hex;
    try {
      // Asked again at the last moment, because the server's verdict was reached before the price
      // existed and this is the call that spends the deposit.
      const allowed = bidAuthority({
        nominated,
        bidder: address,
        priceUnits,
        currency: "USDC",
        now: clock(),
      });
      if (!allowed.may) {
        setMessage(allowed.say);
        setStage("failed");
        return;
      }

      // The routing is `commitFunctionFor`'s, which is where it is tested. Each branch below is
      // only the call that routing names: the arguments differ, the decision does not.
      if (route.functionName === "placeOpenBid") {
        await allow();
        setStage("sending");
        txHash = await writeContractAsync({
          address: registry,
          abi: RFQRegistryAbi,
          functionName: "placeOpenBid",
          args: [BigInt(rfqId), priceUnits, deliverySeconds, proposalHash],
          chainId: chainId as never,
          account: address,
        });
      } else if (commitment === null) {
        return;
      } else if (route.functionName === "commitBid") {
        await allow();
        setStage("sending");
        txHash = await writeContractAsync({
          address: registry,
          abi: RFQRegistryAbi,
          functionName: "commitBid",
          args: [BigInt(rfqId), commitment],
          chainId: chainId as never,
          account: address,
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
          account: address,
        });
      }

      // Before the wait, because from here on a commitment exists whatever this client learns next.
      setSent(txHash);

      // THE RECEIPT READ IS ITS OWN TRY, because its failure is a different fact from the
      // transaction failing. A dropped connection or an RPC timeout here leaves a transaction that
      // may well be mined and this page unable to say which — `unconfirmed` is that state, and it
      // is emphatically not "nothing was committed". Everything the outer catch can still reach
      // after `setSent` is a receipt that came back UNSUCCESSFUL, which is a known outcome.
      let receipt: Awaited<ReturnType<typeof waitForTransactionReceipt>>;
      try {
        receipt = await waitForTransactionReceipt(config, {
          hash: txHash,
          chainId: chainId as never,
        });
      } catch (e) {
        receiptUnreadable(e);
        setStage("unconfirmed");
        return;
      }
      if (receipt.status !== "success") throw new Error("the transaction reverted");
      setCommitted({ txHash });
    } catch (e) {
      setMessage(describeTxError(e));
      setStage("failed");
      return;
    }
    // OUTSIDE THE TRY, DELIBERATELY. The deposit has been taken by the time this runs, and anything
    // `record` could reject with — a server-action transport failure, a session that could not be
    // read, a driver error — would otherwise land in the catch above and render "Nothing was
    // committed." over a bid that exists. A bidder who reads that places a second bid or throws
    // away the reveal file for the first.
    await record(txHash);
  }

  /**
   * A receipt that could not be read, said once for both the places that meet one.
   *
   * It owns the log line and the sentence together, because the two callers were near-verbatim
   * duplicates down to the same `console.error` string — and because the sentence is the whole of
   * N-1: `describeTxError` must not be reached from here, since every network branch of it ends in
   * a claim about whether anything was submitted and this state knows a hash came back.
   */
  function receiptUnreadable(e: unknown) {
    console.error("the commit transaction's receipt could not be read", e);
    setMessage(RECEIPT_UNREADABLE_SAY);
  }

  /**
   * Ask the chain again what became of a transaction this page lost track of. It SENDS NOTHING: it
   * reads one receipt, and on success it goes on to the recording the lost path never reached.
   *
   * THERE IS NO BARE "RECORD IT NOW" IN THAT STATE, DELIBERATELY. `bid_bindings` has no path to
   * withdraw a row, and a binding written for a transaction that turns out never to have landed
   * claims a bid that does not exist — which is the reason this component records AFTER the chain
   * in the first place. So the recording is reached THROUGH the answer rather than offered beside
   * the question, and this is the control that gets the bidder there.
   */
  async function recheck(txHash: Hex) {
    setRechecking(true);
    let receipt: Awaited<ReturnType<typeof waitForTransactionReceipt>>;
    try {
      receipt = await waitForTransactionReceipt(config, {
        hash: txHash,
        chainId: chainId as never,
      });
    } catch (e) {
      receiptUnreadable(e);
      setRechecking(false);
      return;
    }
    setRechecking(false);
    if (receipt.status !== "success") {
      setMessage(undefined);
      setStage("failed");
      return;
    }
    setCommitted({ txHash });
    setMessage(undefined);
    await record(txHash);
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
      account: address,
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
    let recorded: Awaited<ReturnType<typeof recordBidBindingAction>>;
    try {
      recorded = await recordBidBindingAction(requestId, {
        manifestRoot,
        termsHash,
        commitTx: txHash,
      });
    } catch (e) {
      // The action could not be reached at all, which is not a refusal it returned. It lands on the
      // `unrecorded` panel — the bid exists and the deposit is gone, and that panel says so and
      // offers the retry — and never on the panel that says nothing was committed.
      console.error("what the bid answered could not be recorded", e);
      setMessage(RECORD_UNREACHABLE_SAY);
      setStage("unrecorded");
      return;
    }
    if (!recorded.ok) {
      setMessage(recorded.say);
      setStage("unrecorded");
      return;
    }
    setMessage(undefined);
    setStage("done");
  }

  /**
   * The re-offer, drawn on both panels that stand after the commitment rather than written twice.
   *
   * An open bid has no file: `placeOpenBid` carried the price in the clear, there is no secret and
   * nothing to keep, so there is no control here to offer it.
   */
  const fileAgain = () =>
    sealed && saved !== null ? (
      <div className="panel-body">
        <button className="btn" type="button" onClick={takeAgain}>
          Download the reveal file again
        </button>
        <span className="under-button">{SAME_FILE_AGAIN_SAY}</span>
        {reoffered && (
          <div className="note warn" role="alert">
            {reoffered}
          </div>
        )}
      </div>
    ) : null;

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
        {fileAgain()}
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
          <span className="under-button">{RECORD_SENDS_NOTHING_SAY}</span>
        </div>
        {fileAgain()}
      </div>
    );
  }

  /**
   * THE PANEL FOR A TRANSACTION THAT EXISTS AND WHOSE FATE THIS PAGE DOES NOT KNOW.
   *
   * It is `stage === "unconfirmed"` and nothing else: the receipt read threw after the wallet had
   * returned a hash. `sent` is necessarily set here, because that stage is only reached below
   * `setSent`, and `committed` is necessarily unset, because it is only set after a receipt came
   * back successful.
   *
   * IT IS AN EARLY RETURN FOR THE REASON THE SENTENCE GIVES. The state used to fall through to the
   * main render, where the only live controls were the seal buttons — and sealing again replaces
   * this browser's copy of the secret for what may be a LIVE commitment, which is the one action
   * that can turn a recoverable confusion into a forfeited deposit. So this screen offers the
   * question instead: read the chain again, and keep the file.
   */
  if (stage === "unconfirmed") {
    return (
      <div className="panel">
        <div className="head">
          Your bid<span className="hint">sent, fate not established</span>
        </div>
        <div className="note warn" role="alert">
          <b>
            {sealed ? "A commit transaction" : "A bid transaction"} was sent and this page could not
            read its receipt.
          </b>{" "}
          {sealed ? COMMIT_UNCONFIRMED_SAY : OPEN_UNCONFIRMED_SAY}
          <br />
          <span className="mono-sm">{sent}</span>
          {message && (
            <>
              <br />
              {message}
            </>
          )}
        </div>
        <div className="panel-body">
          <button
            className="btn-primary"
            type="button"
            disabled={rechecking || sent === undefined}
            onClick={() => sent !== undefined && void recheck(sent)}
          >
            {rechecking ? "Reading the chain…" : "Read the chain again"}
          </button>
          <span className="under-button">{RECHECK_SENDS_NOTHING_SAY}</span>
        </div>
        {fileAgain()}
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
                    disabled={saved !== null}
                    onChange={(e) => setPrice(e.target.value)}
                  />
                  <span className="field-hint">
                    {saved === null
                      ? "Six decimal places. This is the figure the commitment hides until you reveal."
                      : "Sealed. The commitment hides this figure and the reveal opens at it, so it cannot be changed now — discard the seal below to bid a different price."}
                  </span>
                </div>
                <div className="field">
                  <label htmlFor="days">Delivery (days)</label>
                  <input
                    id="days"
                    value={days}
                    inputMode="numeric"
                    disabled={saved !== null}
                    onChange={(e) => setDays(e.target.value)}
                  />
                  <span className="field-hint">
                    {saved === null
                      ? `The tender's own window is ${Math.floor(deliveryWindow / 86_400)} days, and the contract refuses a bid that exceeds it.`
                      : "Sealed into the commitment with the price, so it cannot be changed now either."}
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

              {sealed && existing !== null && saved === null && (
                <div className="panel-body">
                  <div className="note warn" role="alert">
                    <b>This browser already holds a sealed bid for this tender.</b>{" "}
                    {EXISTING_SEAL_SAY}
                  </div>
                  <div className="kv">
                    <span>Sealed at</span>
                    <b>{sealedFigures(existing)}</b>
                  </div>
                  <div className="kv">
                    <span>Its commitment</span>
                    <b className="mono-sm">{existing.commitHash}</b>
                  </div>
                  <div className="kv">
                    <span>Sealed by</span>
                    <b className="mono-sm">{existing.bidder}</b>
                  </div>
                  <button className="btn" type="button" onClick={() => takeExisting()}>
                    Download that bid's reveal file
                  </button>
                  <span className="under-button">
                    This sends no transaction. It writes out the file for the bid above, from the
                    record this browser still holds.
                  </span>
                </div>
              )}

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
                  {/* The figures the commitment hides, shown beside it: the hash is unreadable, and
                      a bidder has to be able to see that the bid they are about to send is the bid
                      they sealed. */}
                  <div className="kv">
                    <span>Sealed at</span>
                    <b>
                      {usdc(BigInt(saved.price))} · {Math.round(saved.deliverySeconds / 86_400)}{" "}
                      days to deliver
                    </b>
                  </div>
                  <div className="kv">
                    <span>Sealed by</span>
                    <b className="mono-sm">{saved.bidder}</b>
                  </div>
                  <button className="btn-primary" type="button" onClick={take}>
                    {fileDownloaded ? "Download the reveal file again" : "Download the reveal file"}
                  </button>
                  <span className="under-button">
                    {fileDownloaded
                      ? "Downloaded. The transaction is offered below."
                      : "The transaction is not offered until this file has been downloaded. A sealed bid can only be revealed with its exact secret, and a bid that is never revealed forfeits its deposit."}
                  </span>
                  {committed === undefined && sent === undefined ? (
                    <>
                      <button className="btn" type="button" disabled={busy} onClick={discardSeal}>
                        Discard this seal and change the price
                      </button>
                      <span className="under-button">{DISCARD_SEAL_SAY}</span>
                    </>
                  ) : /* N-4: only where a commitment is CONFIRMED. The sentence says a sealed bid
                       that is never revealed forfeits its deposit, and it stood on the same screen
                       as the reverted panel's "the deposit was not taken" — two sentences
                       disagreeing about whether a deposit exists at all. */
                  committed !== undefined ? (
                    <span className="under-button">{SEAL_COMMITTED_SAY}</span>
                  ) : null}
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

              {/* The same routing the transaction takes, so the notice and the call cannot disagree. */}
              {!route.permit && <div className="note">{ALLOWANCE_FIRST_SAY}</div>}
              {sealed && !sealIsForThisBid && saved !== null && (
                <div className="note warn" role="alert">
                  {SEAL_MISMATCH_SAY}
                </div>
              )}
              {/* "Nothing was committed." is gated on there being NO transaction, because that
                  is the only state it is true of. A hash this page is holding and a sentence
                  denying the transaction cannot both be on screen. */}
              {stage === "failed" && sent === undefined && (
                <div className="note warn" role="alert">
                  <b>Nothing was committed.</b> {message}
                </div>
              )}
              {/* A receipt that came back UNSUCCESSFUL, which is the only way the catch is reached
                  once a hash exists: the read failing is `unconfirmed` and returns above. */}
              {stage === "failed" && sent !== undefined && (
                <div className="note warn" role="alert">
                  <b>The transaction was mined and reverted.</b>{" "}
                  {sealed ? COMMIT_REVERTED_SAY : OPEN_REVERTED_SAY}
                  <br />
                  <span className="mono-sm">{sent}</span>
                  {message && (
                    <>
                      <br />
                      {message}
                    </>
                  )}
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
