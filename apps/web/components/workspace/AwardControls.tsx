"use client";

import { recordAwardSent } from "@/app/app/[org]/requests/[id]/opening/stagingActions";
import { Outcome, WalletGate, useSend, wrongAccount } from "@/components/workspace/txSend";
import { chain } from "@/lib/chain";
import { RFQRegistryAbi } from "@sealedrfq/shared";
import { useState } from "react";
import type { Hex } from "viem";
import { useAccount } from "wagmi";

/**
 * The four transactions a tender's own lifecycle is made of after the bids go in, and the only
 * place this application can send them.
 *
 * Until this component existed the app could create a tender, require a Concordium qualification,
 * seal a bid and open one — and nothing else. `award`, `closeNoAward`, `settleDeposit` and
 * `cancelRFQ` were reachable from a script and from a block explorer, which meant the states a
 * buyer most needs to act in were states the product could display at best and never leave.
 *
 * WHY THESE ARE ONE FILE AND NOT FOUR. They share exactly one thing, and it is the thing
 * that is easy to get wrong three times: a write has to reach the right chain from the right
 * account, and every failure along the way has to arrive as a sentence rather than as a viem
 * error. `useSend` in `txSend.tsx` holds that once. What each control knows about ITS OWN transaction — who
 * may send it, what it needs, and what it does to whose money — stays in the control, because
 * those three things are not alike and a shared abstraction over them would hide the differences
 * that matter.
 *
 * NOTHING HERE DECIDES WHETHER A CONTROL IS SHOWN. `openingPlan` does that, from the phase and the
 * stored status, and the page renders what it answers. This file assumes it is being rendered
 * because the transaction it sends can succeed, and its own checks are about the WALLET — a
 * different account, a different network — which the server cannot know.
 *
 * THE ARGUMENTS ARRIVE AS STRINGS. A uint256 crossing the server-to-client boundary cannot be a
 * bigint (Next.js cannot serialise one) and must not be a number: two distinct tender ids collapse
 * onto the same double. `BigInt(rfqId)` here is the inverse of the `.toString()` on the page, and
 * the round trip is exact.
 */

/**
 * Award the tender: the one transaction on this surface that only the buyer can send.
 *
 * THE EVALUATION HASH IS NOT OURS TO CHOOSE. `RFQRegistry.award` asks the attestation log whether
 * `awardSubject(rfqId, winner)` has an AWARD_RECOMMENDATION anchored under exactly this hash, and
 * reverts `EvaluationNotAttested` if not. So the hash comes from the agent's own memo and the
 * button does not exist without one — which is the architecture rather than a limitation: the
 * machine's recommendation is a precondition for the award, and the award is still the buyer's
 * signature. Gate G8 in reverse.
 *
 * THE RUBRIC HASH COMES OFF THE TENDER, read from `getRFQ`, because `ProcurementPolicy.checkAward`
 * compares what is passed with what the tender fixed before bids opened. Passing the rubric the
 * page happens to render would let a changed rubric award against a tender that never published it.
 */
export function AwardTender({
  rfqId,
  registry,
  buyer,
  winner,
  evaluationHash,
  rubricHash,
  price,
  recordTo,
}: {
  rfqId: string;
  registry: Hex;
  buyer: Hex;
  winner: Hex;
  evaluationHash: Hex;
  rubricHash: Hex;
  /** The recommended price, for the confirmation sentence. Display only; the chain reads the bid. */
  price: string;
  /**
   * The staged decision this award executes, so the record can be closed once the chain accepts it.
   *
   * WHY THIS COMPONENT KNOWS ABOUT THE RECORD AT ALL. The decision is the point of staging the
   * award — draft, announced, then done — and an award that lands without being written back leaves
   * that record stuck at "announced" forever, which is the one state a reader would take to mean
   * the money has not moved. The hash exists only here, for the moment between the wallet returning
   * it and the page reloading, so this is the only place the write can be made from.
   *
   * It is attempted AFTER the receipt is confirmed and its failure is NOT reported as a failed
   * award, because the award happened: the sentence names the record and not the transaction.
   */
  recordTo?: { requestId: string; decisionId: string };
}) {
  const { state, send, walletBlocked } = useSend();
  const { address } = useAccount();
  const [confirmed, setConfirmed] = useState(false);

  // The buyer's own wallet. `wrongAccount` compares case-insensitively and answers null for a
  // wallet that is not connected yet, which the gate below handles and this must not pre-empt.
  const notTheBuyer = wrongAccount(address, buyer);

  if (walletBlocked) return <WalletGate blocked={walletBlocked} />;

  if (notTheBuyer) {
    return (
      <div className="note warn">
        This tender was created by <span className="mono">{buyer}</span> and only that account, or
        an account holding the registry's AWARDER role, may award it. You are connected as{" "}
        <span className="mono">{notTheBuyer}</span>. Switch accounts in your wallet; there is
        nothing to change here.
      </div>
    );
  }

  return (
    <div className="panel-body">
      <div className="kv">
        <span>Winner</span>
        <b className="mono">{winner}</b>
      </div>
      <div className="kv">
        <span>Award price</span>
        <b>{price} USDC</b>
      </div>
      <div className="kv">
        <span>Against evaluation</span>
        <b className="mono">{evaluationHash}</b>
      </div>
      <label style={{ display: "block", margin: "14px 0" }}>
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(e) => setConfirmed(e.target.checked)}
        />{" "}
        I am awarding this tender to the account above at the price above.
      </label>
      <button
        type="button"
        className="btn-primary"
        disabled={state.busy || !confirmed}
        onClick={() =>
          send(
            {
              address: registry,
              abi: RFQRegistryAbi,
              functionName: "award",
              args: [BigInt(rfqId), winner, evaluationHash, rubricHash],
              chainId: chain.id as never,
            },
            async (hash) => {
              const awarded =
                "Awarded. Your unspent budget has been credited back to you, and the price, your " +
                "stake and the winner's deposit have moved into the escrow as their performance " +
                "stake. The engagement has started and its milestones are now the live record.";
              if (!recordTo) return awarded;
              const written = await recordAwardSent(recordTo.requestId, {
                decisionId: recordTo.decisionId,
                awardTx: hash,
              });
              // THE AWARD HAPPENED EITHER WAY. A failed write-back is a gap in the workspace's
              // record, not a failed transaction, and telling a buyer their award failed because a
              // row did not save would be the worse of the two mistakes by a long way.
              return written.ok
                ? awarded
                : `${awarded} This workspace could not close the decision record against it (${written.error}) — the award is on chain regardless; reload the page.`;
            },
          )
        }
      >
        {state.busy ? "Awarding…" : "Award this tender"}
      </button>
      <span className="under-button">
        Irreversible. The registry records the winner, the price and the evaluation hash, starts the
        escrow, and will not accept a second award on this tender. The checkbox is here because
        nothing after this transaction can undo it.
      </span>
      <Outcome state={state} />
    </div>
  );
}

/**
 * Close a tender that cannot be awarded.
 *
 * PERMISSIONLESS, AND THE COPY SAYS SO. `closeNoAward` checks the clock and the reveal count, not
 * the sender: anyone may send it once the tender has expired or become unawardable. That is a
 * feature and not a gap — a buyer who walks away cannot strand a bidder's deposit, because the
 * bidder can close the tender themselves and then settle.
 *
 * IT IS ALSO THE STEP EVERY OTHER SETTLEMENT WAITS ON, which is why this control is offered in a
 * phase that already reads NoAward. `settleDeposit` tests the STORED status, so until this
 * transaction lands every deposit on the tender reads `Held` and every settle reverts `WrongPhase`.
 */
export function CloseNoAward({ rfqId, registry }: { rfqId: string; registry: Hex }) {
  const { state, send, walletBlocked } = useSend();

  if (walletBlocked) return <WalletGate blocked={walletBlocked} />;

  return (
    <div className="panel-body">
      <button
        type="button"
        className="btn-primary"
        disabled={state.busy}
        onClick={() =>
          send(
            {
              address: registry,
              abi: RFQRegistryAbi,
              functionName: "closeNoAward",
              args: [BigInt(rfqId)],
              chainId: chain.id as never,
            },
            () =>
              "Closed with no award. The budget and the buyer's stake have been credited back to " +
              "the buyer, and each bid's deposit can now be settled — refunded to a bidder who " +
              "opened their bid, forfeited to the buyer by one who did not.",
          )
        }
      >
        {state.busy ? "Closing…" : "Close with no award"}
      </button>
      <span className="under-button">
        Anyone may send this once a tender has expired or become unawardable, so it is not a power
        this page grants you. Nothing is paid out to anyone until it lands.
      </span>
      <Outcome state={state} />
    </div>
  );
}

/**
 * Withdraw a tender nobody has bid on.
 *
 * THE BUYER'S OWN, AND THE ONLY ONE OF THESE FOUR THAT STOPS BEING AVAILABLE RATHER THAN BECOMING
 * AVAILABLE. `cancelRFQ` tests `status == Open && commitCount == 0`: the first sealed bid closes it
 * permanently, because by then somebody has paid a deposit to be in this tender and the buyer may
 * not make that cost retrospective by withdrawing. So the control exists in a window that shuts on
 * somebody else's action, not on a clock, and the copy says which.
 *
 * NOT A REFUSAL ANYBODY CAN FIX FROM HERE. If a bid lands between the page rendering and the
 * transaction landing, the registry reverts `CannotCancel` and that is the right answer — the
 * confirmation below exists because there is no undo on the other side, not because this page
 * doubts the state it read.
 */
export function CancelTender({
  rfqId,
  registry,
  buyer,
  budget,
  stake,
}: {
  rfqId: string;
  registry: Hex;
  buyer: Hex;
  /** The escrowed budget, for the confirmation sentence. Display only. */
  budget: string;
  /** The buyer's own stake, likewise. */
  stake: string;
}) {
  const { state, send, walletBlocked } = useSend();
  const { address } = useAccount();
  const [confirmed, setConfirmed] = useState(false);

  const notTheBuyer = wrongAccount(address, buyer);

  if (walletBlocked) return <WalletGate blocked={walletBlocked} />;

  if (notTheBuyer) {
    return (
      <div className="note warn">
        Only <span className="mono">{buyer}</span>, the account that created this tender and holds
        its escrow, may withdraw it — there is no role that substitutes for it here, unlike the
        award. You are connected as <span className="mono">{notTheBuyer}</span>.
      </div>
    );
  }

  return (
    <div className="panel-body">
      <div className="kv">
        <span>Returned to you</span>
        <b>
          {budget} + {stake} USDC
        </b>
      </div>
      <label style={{ display: "block", margin: "14px 0" }}>
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(e) => setConfirmed(e.target.checked)}
        />{" "}
        I am withdrawing this tender from the market.
      </label>
      <button
        type="button"
        className="btn-primary"
        disabled={state.busy || !confirmed}
        onClick={() =>
          send(
            {
              address: registry,
              abi: RFQRegistryAbi,
              functionName: "cancelRFQ",
              args: [BigInt(rfqId)],
              chainId: chain.id as never,
            },
            () =>
              "Withdrawn. The registry records this tender as cancelled and your budget and stake " +
              "have been credited back to you — a credit, not a transfer, so you withdraw them " +
              "yourself. No further bid can be placed and this tender cannot be reopened.",
          )
        }
      >
        {state.busy ? "Withdrawing…" : "Withdraw this tender"}
      </button>
      <span className="under-button">
        Permitted only while nothing has been sealed. The moment any supplier seals a bid the
        registry refuses this, and it stays refused — so if a bid arrives before this transaction
        lands, it will revert and the tender will carry on.
      </span>
      <Outcome state={state} />
    </div>
  );
}

/**
 * Settle the deposits, one bidder at a time.
 *
 * ONE TRANSACTION PER BIDDER BECAUSE THE CONTRACT HAS NO LOOP. `BidDeposit`'s docstring says why:
 * "no loops over bidders" is what keeps a tender with many bids from becoming a tender nobody can
 * settle. So this renders a row per held deposit and names what each one will do, which also makes
 * the forfeit legible before it happens rather than afterwards.
 *
 * THE OUTCOME IS NOT THIS COMPONENT'S CHOICE and is shown as the contract decides it: a revealed
 * bid refunds to its bidder, an unrevealed one forfeits to the buyer. Both are read off the bid.
 */
export function SettleDeposits({
  rfqId,
  registry,
  held,
}: {
  rfqId: string;
  registry: Hex;
  /** Every bid whose deposit still reads `Held`, with what settling it will do. */
  held: ReadonlyArray<{ bidder: Hex; revealed: boolean }>;
}) {
  const { state, send, walletBlocked } = useSend();
  const [sending, setSending] = useState<Hex | null>(null);

  if (walletBlocked) return <WalletGate blocked={walletBlocked} />;

  return (
    <div className="panel-body">
      {held.map((h) => (
        <div key={h.bidder} className="kv">
          <span className="mono">{`${h.bidder.slice(0, 10)}…${h.bidder.slice(-6)}`}</span>
          <span>
            <b>{h.revealed ? "refund to the bidder" : "forfeit to the buyer"}</b>{" "}
            <button
              type="button"
              className="btn sm"
              disabled={state.busy}
              onClick={() => {
                setSending(h.bidder);
                void send(
                  {
                    address: registry,
                    abi: RFQRegistryAbi,
                    functionName: "settleDeposit",
                    args: [BigInt(rfqId), h.bidder],
                    chainId: chain.id as never,
                  },
                  () =>
                    h.revealed
                      ? "Settled: the deposit has been credited back to the bidder, who opened " +
                        "their bid. It is a credit and not a transfer — they withdraw it themselves."
                      : "Settled: the deposit has been credited to the buyer. This bidder sealed a " +
                        "price and never opened it, which is what a forfeit is for.",
                );
              }}
            >
              {state.busy && sending === h.bidder ? "Settling…" : "Settle"}
            </button>
          </span>
        </div>
      ))}
      <span className="under-button">
        One transaction each, because the registry deliberately keeps no loop over bidders. Anyone
        may send these; a bidder owed a refund need not wait for the buyer to do it.
      </span>
      <Outcome state={state} />
    </div>
  );
}
