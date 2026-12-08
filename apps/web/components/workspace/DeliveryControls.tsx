"use client";

import { Outcome, WalletGate, useSend, wrongAccount } from "@/components/workspace/txSend";
import { chain } from "@/lib/chain";
import { AgenticCommerceAbi, SealedRFQAdapterAbi } from "@sealedrfq/shared";
import { useState } from "react";
import { type Hex, keccak256, toHex } from "viem";
import { useAccount } from "wagmi";

/**
 * Every transaction the post-award half of a tender is made of, and the only place this application
 * can send them.
 *
 * NINE TRANSACTIONS AND TWO CONTRACTS. The engagement lives on `SealedRFQAdapter`, which holds the
 * price and both stakes; the delivery itself is a submission against an ERC-8183 job on the
 * `AgenticCommerce` instance the adapter opened it in. So the supplier's one action goes to a
 * different address from everything else on this surface, and that is not an inconsistency to hide:
 * the job is where the money for this milestone actually sits, and the adapter is its client, its
 * evaluator and its hook.
 *
 * WHO MAY SEND WHAT IS THE CONTRACT'S ANSWER AND NOT THIS FILE'S. Four of these are permissionless
 * by design — `autoRelease`, `settleExpired`, `finalizeRejection` and `withdraw` — and that design
 * is the whole protection each party has against the other going quiet. A buyer who stops answering
 * cannot withhold payment, and a supplier who never delivers cannot strand the escrow, because in
 * both cases somebody else can send the transaction that resolves it. The copy says so every time,
 * because a control that looks like a privilege when it is a safeguard teaches the wrong thing about
 * what this system guarantees.
 *
 * WHAT IS OFFERED IS DECIDED BY `deliveryPlan`, from the engagement status, the job status and the
 * chain's clock. These components assume they are rendered because their transaction can succeed,
 * and their own checks are about the WALLET — a different account, a different network — which the
 * server cannot know.
 *
 * THE ARGUMENTS ARRIVE AS STRINGS. A uint256 crossing the server-to-client boundary cannot be a
 * bigint and must not be a number: two distinct ids collapse onto the same double.
 */

/**
 * A short reason, as bytes32, in the spelling this codebase already reads back.
 *
 * `publishParams.ts` encodes its labels as `toHex(text.slice(0, 31), { size: 32 })` and `lib/rfq.ts`
 * decodes them with `decodeLabel`, so a reason written this way is legible wherever those labels
 * are. THE TRUNCATION IS VISIBLE IN THE UI rather than silent here: a rejection's reason is the
 * only record of why a supplier was not paid, and quietly cutting it in half is not an acceptable
 * way to fit it into a word.
 */
export const REASON_MAX = 31;
const reasonHex = (text: string) => toHex(text.slice(0, REASON_MAX), { size: 32 });

/** Six-decimal USDC for display. The chain's own figures arrive already formatted. */
const instant = (unix: number) =>
  unix === 0 ? "—" : `${new Date(unix * 1000).toISOString().slice(0, 19).replace("T", " ")}Z`;

/**
 * The supplier delivers: a commitment to what was delivered, against the open job.
 *
 * THE CONTRACT NEVER SEES THE THING, ONLY A HASH OF IT, and the UI has to make that true rather
 * than merely say it. So the file picker hashes in the browser and uploads nothing — the bytes never
 * leave the machine, and what goes on chain is 32 bytes that prove the file later. A supplier who
 * already has the hash from somewhere else can paste it instead, because this application is not
 * the only thing allowed to have produced it.
 *
 * `submit` GOES TO THE ACP INSTANCE AND NOT TO THE ADAPTER, because the job is where the escrow for
 * this milestone is. The adapter is the job's hook and gets told: it is the hook that enforces the
 * delivery deadline and records `submittedAt`, so this one transaction updates both contracts.
 */
export function SubmitDelivery({
  jobId,
  acp,
  supplier,
  deadline,
}: {
  jobId: string;
  acp: Hex;
  supplier: Hex;
  /** The delivery deadline, for the sentence. The hook refuses the submission past it. */
  deadline: number;
}) {
  const { state, send, walletBlocked } = useSend();
  const { address } = useAccount();
  const [hash, setHash] = useState("");
  const [hashedFrom, setHashedFrom] = useState<string | null>(null);

  const notTheSupplier = wrongAccount(address, supplier);
  const valid = /^0x[0-9a-fA-F]{64}$/.test(hash);

  if (walletBlocked) return <WalletGate blocked={walletBlocked} />;

  if (notTheSupplier) {
    return (
      <div className="note warn">
        This engagement's supplier is <span className="mono">{supplier}</span>, and the escrow job
        will take a submission from that account and no other. You are connected as{" "}
        <span className="mono">{notTheSupplier}</span>.
      </div>
    );
  }

  return (
    <div className="panel-body">
      <label className="field">
        <span>Hash a file</span>
        <input
          type="file"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            const bytes = new Uint8Array(await file.arrayBuffer());
            setHash(keccak256(bytes));
            setHashedFrom(`${file.name} · ${bytes.length.toLocaleString()} bytes`);
          }}
        />
      </label>
      {hashedFrom && (
        <span className="under-button">
          Hashed <b>{hashedFrom}</b> in this browser. The file was not uploaded anywhere and this
          application does not keep it — you do, and the hash below is what proves it was this one.
        </span>
      )}
      <label className="field">
        <span>Deliverable hash</span>
        <input
          type="text"
          className="mono"
          value={hash}
          placeholder="0x…"
          onChange={(e) => {
            setHash(e.target.value.trim());
            setHashedFrom(null);
          }}
        />
      </label>
      {hash !== "" && !valid && (
        <div className="note warn">
          That is not a 32-byte hash. It is <span className="mono">0x</span> followed by 64
          hexadecimal digits — what <span className="mono">keccak256</span> of your deliverable
          produces.
        </div>
      )}
      <button
        type="button"
        className="btn-primary"
        disabled={state.busy || !valid}
        onClick={() =>
          send(
            {
              address: acp,
              abi: AgenticCommerceAbi,
              functionName: "submit",
              args: [BigInt(jobId), hash as Hex, "0x"],
              chainId: chain.id as never,
            },
            () =>
              "Submitted. The job records your deliverable's hash and the engagement records the " +
              "moment, which starts the buyer's inspection window. If they neither accept nor " +
              "reject before it runs out, you can release the payment yourself.",
          )
        }
      >
        {state.busy ? "Submitting…" : "Submit this delivery"}
      </button>
      <span className="under-button">
        Due by {instant(deadline)}. The adapter is the job's hook and refuses a submission after
        that, so a late delivery is not a late payment — it is no delivery at all.
      </span>
      <Outcome state={state} />
    </div>
  );
}

/** The buyer records that the goods arrived. Not an acceptance and not a rejection. */
export function ConfirmReceipt({
  rfqId,
  adapter,
  buyer,
}: {
  rfqId: string;
  adapter: Hex;
  buyer: Hex;
}) {
  const { state, send, walletBlocked } = useSend();
  const { address } = useAccount();
  const notTheBuyer = wrongAccount(address, buyer);

  if (walletBlocked) return <WalletGate blocked={walletBlocked} />;
  if (notTheBuyer) {
    return (
      <div className="note warn">
        Only <span className="mono">{buyer}</span> can acknowledge receipt on this engagement. You
        are connected as <span className="mono">{notTheBuyer}</span>.
      </div>
    );
  }

  return (
    <div className="panel-body">
      <button
        type="button"
        className="btn"
        disabled={state.busy}
        onClick={() =>
          send(
            {
              address: adapter,
              abi: SealedRFQAdapterAbi,
              functionName: "confirmReceipt",
              args: [BigInt(rfqId)],
              chainId: chain.id as never,
            },
            () =>
              "Recorded. Your inspection window now runs from this moment rather than from the " +
              "transit allowance, so you have the full window to examine what arrived. You can " +
              "still reject it — acknowledging that something came is not accepting it.",
          )
        }
      >
        {state.busy ? "Recording…" : "Confirm the goods arrived"}
      </button>
      <span className="under-button">
        This says the shipment is here, not that it is right. Confirming is in your own interest: if
        you never do, the inspection clock starts anyway once the transit allowance has run, as
        though the goods had arrived on the last day they plausibly could.
      </span>
      <Outcome state={state} />
    </div>
  );
}

/**
 * The buyer accepts or rejects the delivered milestone.
 *
 * ONE COMPONENT FOR BOTH, because they are one decision with two answers and the reason field is
 * shared. Separating them would put the same input in two panels and invite a reason typed into one
 * and a button pressed in the other.
 *
 * A REJECTION'S REASON IS REQUIRED AND AN ACCEPTANCE'S IS NOT, which is the contract's own
 * asymmetry: `rejectMilestone` reverts `ReasonRequired` on an empty word. Refusing to pay is a
 * recorded act and paying is not, because the record exists for the dispute that may follow.
 */
export function ReviewMilestone({
  rfqId,
  adapter,
  buyer,
  milestone,
  amount,
}: {
  rfqId: string;
  adapter: Hex;
  buyer: Hex;
  /** One-based, for the copy. */
  milestone: string;
  /** What accepting pays out now, net of retention. Display only. */
  amount: string;
}) {
  const { state, send, walletBlocked } = useSend();
  const { address } = useAccount();
  const [reason, setReason] = useState("");
  const notTheBuyer = wrongAccount(address, buyer);
  const over = reason.length > REASON_MAX;

  if (walletBlocked) return <WalletGate blocked={walletBlocked} />;
  if (notTheBuyer) {
    return (
      <div className="note warn">
        This milestone is reviewed by <span className="mono">{buyer}</span>, or by an account
        holding the adapter's VERIFIER role with an attested memo behind its reason. You are
        connected as <span className="mono">{notTheBuyer}</span>.
      </div>
    );
  }

  return (
    <div className="panel-body">
      <label className="field">
        <span>Reason — required to reject, recorded either way</span>
        <input
          type="text"
          value={reason}
          maxLength={60}
          placeholder="e.g. matches spec, or short by 40 units"
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
      {over && (
        <div className="note warn">
          A reason goes on chain as one 32-byte word, so only the first {REASON_MAX} characters are
          recorded — this one would be stored as “{reason.slice(0, REASON_MAX)}”. Shorten it rather
          than letting the chain cut it, because this is the only record of why.
        </div>
      )}
      {/*
        ONE ROW, WITH A GAP, which `test/mobile.test.ts` pins: two hard-edged buttons as immediate
        siblings read as a single control with a seam down it, and on a handset the first one's
        shadow lands on the second. It matters more here than anywhere else in this application —
        these two buttons are "pay" and "refuse to pay", and a reader who thinks they are one
        control is a reader about to press the wrong half of it.
      */}
      <div className="button-row">
        <button
          type="button"
          className="btn-primary"
          disabled={state.busy || over}
          onClick={() =>
            send(
              {
                address: adapter,
                abi: SealedRFQAdapterAbi,
                functionName: "acceptMilestone",
                args: [BigInt(rfqId), reasonHex(reason)],
                chainId: chain.id as never,
              },
              () =>
                `Accepted. ${amount} USDC has been credited to the supplier for ${milestone}, less ` +
                "the retention held back until the final acceptance. If this was the last milestone " +
                "the retention and their performance stake are released now too, and your own " +
                "stake comes back to you.",
            )
          }
        >
          {state.busy ? "Working…" : `Accept ${milestone}`}
        </button>
        <button
          type="button"
          className="btn"
          disabled={state.busy || reason.trim() === "" || over}
          onClick={() =>
            send(
              {
                address: adapter,
                abi: SealedRFQAdapterAbi,
                functionName: "rejectMilestone",
                args: [BigInt(rfqId), reasonHex(reason)],
                chainId: chain.id as never,
              },
              () =>
                "Rejected, with your reason recorded on chain. The milestone's money has come back " +
                "to the adapter and the supplier now has until the dispute deadline to escalate to " +
                "the arbiter. If they do not, anyone may finalise it and everything still escrowed " +
                "comes to you.",
            )
          }
        >
          {state.busy ? "Working…" : "Reject it"}
        </button>
      </div>
      <span className="under-button">
        Accepting pays {amount} USDC now. Rejecting pays nothing and opens the supplier's window to
        dispute it — which is why the reason is required for that and recorded for both.
      </span>
      <Outcome state={state} />
    </div>
  );
}

/**
 * The buyer gives the supplier more time.
 *
 * THE ONLY INSTRUMENT ANYWHERE THAT MOVES A DELIVERY DEADLINE, and it is refused the moment the
 * deadline passes. So the input is bounded on both sides by the contract's own arithmetic: strictly
 * later than the current deadline, and no later than the job's expiry less a transit and an
 * inspection window — because time given to deliver into a job that expires before the supplier
 * can be paid is not time given at all.
 */
export function ExtendDelivery({
  rfqId,
  adapter,
  buyer,
  deadline,
  latest,
}: {
  rfqId: string;
  adapter: Hex;
  buyer: Hex;
  deadline: number;
  /** `job.expiredAt - transitWindow - acceptanceWindow`, computed by the reader. */
  latest: number;
}) {
  const { state, send, walletBlocked } = useSend();
  const { address } = useAccount();
  const maxHours = Math.floor((latest - deadline) / 3600);
  const [hours, setHours] = useState(maxHours > 0 ? Math.min(24, maxHours) : 0);
  const notTheBuyer = wrongAccount(address, buyer);
  const when = deadline + hours * 3600;
  const ok = hours > 0 && when > deadline && when <= latest;

  if (walletBlocked) return <WalletGate blocked={walletBlocked} />;
  if (notTheBuyer) {
    return (
      <div className="note warn">
        Only <span className="mono">{buyer}</span> can extend this deadline — it relaxes their own
        term. You are connected as <span className="mono">{notTheBuyer}</span>.
      </div>
    );
  }
  if (maxHours <= 0) {
    return (
      <div className="note">
        There is no room to extend. The job itself expires at a point that leaves no space for a
        later deadline plus the transit and inspection windows that have to fit after it, so the
        contract would refuse any new deadline. The remedy at this point is the settlement below,
        not more time.
      </div>
    );
  }

  return (
    <div className="panel-body">
      <label className="field">
        <span>Extend by (hours, up to {maxHours})</span>
        <input
          type="number"
          min={1}
          max={maxHours}
          value={hours}
          onChange={(e) => setHours(Number(e.target.value))}
        />
      </label>
      <div className="kv">
        <span>New deadline</span>
        <b>{instant(when)}</b>
      </div>
      <button
        type="button"
        className="btn"
        disabled={state.busy || !ok}
        onClick={() =>
          send(
            {
              address: adapter,
              abi: SealedRFQAdapterAbi,
              functionName: "extendDelivery",
              args: [BigInt(rfqId), BigInt(when)],
              chainId: chain.id as never,
            },
            () =>
              `Extended to ${instant(when)}. The supplier can submit until then, and nothing else ` +
              "about the engagement has changed — the same milestone, the same money, the same " +
              "inspection window afterwards.",
          )
        }
      >
        {state.busy ? "Extending…" : "Give more time"}
      </button>
      <span className="under-button">
        Currently due {instant(deadline)}, and no later than {instant(latest)} whatever you choose.
        Only possible before the deadline passes: an extension afterwards would be reopening a
        forfeiture, which is a different decision the contract does not offer.
      </span>
      <Outcome state={state} />
    </div>
  );
}

/**
 * One of the three permissionless settlements, rendered from a description of itself.
 *
 * THESE THREE ARE ONE COMPONENT BECAUSE THEY ARE ONE SHAPE: no arguments but the tender, no
 * account check, one button, and a sentence about what moves. What differs is only which function
 * and what it does, so making them three components would be three copies of a button. The
 * sentences are the caller's because they are the whole substance.
 */
export function Permissionless({
  rfqId,
  adapter,
  action,
  label,
  busyLabel,
  explain,
  done,
}: {
  rfqId: string;
  adapter: Hex;
  action: "autoRelease" | "settleExpired" | "finalizeRejection";
  label: string;
  busyLabel: string;
  explain: string;
  done: string;
}) {
  const { state, send, walletBlocked } = useSend();
  if (walletBlocked) return <WalletGate blocked={walletBlocked} />;

  return (
    <div className="panel-body">
      <button
        type="button"
        className="btn"
        disabled={state.busy}
        onClick={() =>
          send(
            {
              address: adapter,
              abi: SealedRFQAdapterAbi,
              functionName: action,
              args: [BigInt(rfqId)],
              chainId: chain.id as never,
            },
            () => done,
          )
        }
      >
        {state.busy ? busyLabel : label}
      </button>
      <span className="under-button">{explain}</span>
      <Outcome state={state} />
    </div>
  );
}

/**
 * The supplier escalates a rejection to the arbiter.
 *
 * ONLY THE SUPPLIER, AND ONLY INSIDE THE WINDOW. `raiseDispute` takes it from nobody else, which is
 * the point: a dispute is the rejected party's own decision to contest, and the window exists so
 * that a rejection does not stay open indefinitely.
 */
export function RaiseDispute({
  rfqId,
  adapter,
  supplier,
  deadline,
}: {
  rfqId: string;
  adapter: Hex;
  supplier: Hex;
  deadline: number;
}) {
  const { state, send, walletBlocked } = useSend();
  const { address } = useAccount();
  const notTheSupplier = wrongAccount(address, supplier);

  if (walletBlocked) return <WalletGate blocked={walletBlocked} />;
  if (notTheSupplier) {
    return (
      <div className="note warn">
        Only <span className="mono">{supplier}</span>, the rejected party, can contest this. You are
        connected as <span className="mono">{notTheSupplier}</span>.
      </div>
    );
  }

  return (
    <div className="panel-body">
      <button
        type="button"
        className="btn-primary"
        disabled={state.busy}
        onClick={() =>
          send(
            {
              address: adapter,
              abi: SealedRFQAdapterAbi,
              functionName: "raiseDispute",
              args: [BigInt(rfqId)],
              chainId: chain.id as never,
            },
            () =>
              "Disputed. The engagement is now with the arbiter, and neither you nor the buyer can " +
              "move it on from here: they split everything still escrowed in one transaction, with " +
              "a reason recorded against it.",
          )
        }
      >
        {state.busy ? "Escalating…" : "Dispute this rejection"}
      </button>
      <span className="under-button">
        Before {instant(deadline)}. After that the rejection is final and everything still escrowed
        — your performance stake included — goes to the buyer, so this window is the whole of your
        remedy.
      </span>
      <Outcome state={state} />
    </div>
  );
}

/**
 * Take a credit the adapter is holding for you.
 *
 * `withdraw()` TAKES NO ARGUMENTS AND PAYS ONLY ITS CALLER, which is why there is nothing to check
 * here beyond the wallet being connected: the contract reads `withdrawable[msg.sender]` and nobody
 * can withdraw to anywhere else. Pull-over-push is deliberate — nothing is ever force-sent, so that
 * a recipient on Arc's protocol blocklist cannot brick a milestone for everybody else — and the
 * consequence is this button: money already decided sits credited until its owner asks for it.
 */
export function WithdrawCredit({ adapter, amount }: { adapter: Hex; amount: string }) {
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
              address: adapter,
              abi: SealedRFQAdapterAbi,
              functionName: "withdraw",
              chainId: chain.id as never,
            },
            () =>
              "Withdrawn. The adapter has transferred everything it was holding for your account " +
              "and your credit there is now zero.",
          )
        }
      >
        {state.busy ? "Withdrawing…" : `Withdraw ${amount} USDC`}
      </button>
      <span className="under-button">
        Pays the connected account and nothing else: the contract reads the credit against the
        sender's own address. The figure shown is what is credited to this engagement's side you are
        on — if your wallet is a different account, the transaction will pay whatever that one is
        owed instead.
      </span>
      <Outcome state={state} />
    </div>
  );
}
