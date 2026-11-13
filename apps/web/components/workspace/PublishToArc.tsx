"use client";

import {
  type RecordInput,
  recordPublishedRfqAction,
} from "@/app/app/[org]/requests/[id]/publishActions";
import { CHAIN_ID, chain } from "@/lib/chain";
import { PRESETS, applyPreset, toLocalInput } from "@/lib/deadlines";
import { signUsdcPermit } from "@/lib/permit";
import { v2Contracts } from "@/lib/v2/arcEvidence";
import {
  CONCORDIUM_GATE_ABI,
  type PublishForm,
  type PublishPack,
  type PublishRequest,
  buildCreateParams,
  publishable,
} from "@/lib/v2/publishParams";
import { RfqIdUnreadable, rfqIdFromReceipt } from "@/lib/v2/publishReceipt";
import { describeTxError } from "@/lib/txError";
import { ProcurementPolicyAbi, RFQRegistryAbi } from "@sealedrfq/shared";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { type Address, formatUnits } from "viem";
import { useAccount, useConfig, useConnect, useSwitchChain, useWriteContract } from "wagmi";
import { getBlock, readContract, waitForTransactionReceipt } from "wagmi/actions";

/**
 * Publish a workspace request as an on-chain RFQ, with the buyer's own wallet signing.
 *
 * Three things here are not presentation and should not be simplified away.
 *
 * **The RFQ id comes from the receipt.** `lib/v2/publishReceipt.ts` says why at length: a counter
 * read after the write is a race, and a link recorded against the wrong tender is worse than no
 * link, because the audit surface shows it as fact.
 *
 * **The transaction and the recording can diverge.** Money is committed on Arc by the time the
 * recording is attempted, and the recording can still fail — a policy refusal, a lost connection, a
 * duplicate row. That state is real, permanent until someone acts, and reported as what it is:
 * published, not recorded, with the id and the hash in front of the buyer and a button that retries
 * only the recording. It is never reported as success. This follows `ProveQualification.tsx`, which
 * handles the same shape for a qualification.
 *
 * **The gate is a second transaction.** `requireConcordium` is the buyer's call, separate from
 * creation by design, so there is a window in which the tender is open and ungated. If the first
 * write lands and the second does not, the link is recorded with no qualification period — which is
 * the truth — and the buyer is told the tender is currently ungated.
 */
type Phase =
  | "idle"
  | "permit"
  | "creating"
  | "gating"
  | "recording"
  | "done"
  | "unrecorded"
  | "unidentified"
  | "failed";

type Published = {
  rfqId: bigint;
  txHash: `0x${string}`;
  /** Null when the tender ended up without a Concordium gate, for either reason. */
  tenderId: bigint | null;
  /** Set when the gate was asked for and its transaction did not land. */
  gateFailure?: string;
  /** The manifest root this transaction committed, kept so the recording can check it. */
  manifestRoot: `0x${string}`;
  /** Set when the recording found that root is no longer the current version's. */
  staleCommitment?: string;
};

type ChainFacts = {
  /** Chain time when the facts were read. */
  now: number;
  /** This device's clock at that moment, used only as a stopwatch — never as a source of time. */
  readAt: number;
  policy: { minBuyerStakeBps: number; minDepositBps: number };
  v1Qualifier: Address | null;
};

const usdc = (v: bigint) => `${formatUnits(v, 6)} USDC`;

/**
 * `pack` is the published pack version the tender will commit to, or null when the request has
 * none. It is read on the server — `pack_versions` is behind row-level security and this component
 * has no database — and passed down rather than fetched, which also means the refusal for a missing
 * pack is decided once, in `buildCreateParams`, and not twice with two chances to disagree.
 */
export function PublishToArc({
  request,
  pack,
  refusal,
}: { request: PublishRequest; pack: PublishPack | null; refusal?: string }) {
  const registry = v2Contracts?.QualifiedRFQRegistryV2;
  const config = useConfig();
  const router = useRouter();
  const { address, isConnected, chainId: walletChain } = useAccount();
  const { connect, connectors } = useConnect();
  const { switchChain } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();

  const [facts, setFacts] = useState<ChainFacts | null>(null);
  const [factsError, setFactsError] = useState<string>();
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState<string>();
  const [published, setPublished] = useState<Published>();

  const preset = PRESETS[PRESETS.length - 1];
  const [form, setForm] = useState<PublishForm>({
    budget: "",
    deadlines: { reveal: "", award: "" },
    deliveryWindowSeconds: 86_400,
    acceptanceWindowSeconds: 14_400,
    invitees: "",
    concordiumGate: true,
    publishPublicly: false,
  });
  const set = <K extends keyof PublishForm>(key: K, value: PublishForm[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  /**
   * The policy floors and the V1 hook are read, not assumed.
   *
   * Both decide what the contract will accept: the deposit and stake floors come from
   * `ProcurementPolicy` and can be changed by its admin, and asking for `requiresQualification`
   * without a V1 qualifier reverts the creation outright. Guessing either means offering a
   * transaction that cannot succeed.
   */
  const load = useCallback(async () => {
    const v2 = v2Contracts;
    if (!v2 || !registry) return;
    try {
      const [block, policy, qualifier] = await Promise.all([
        getBlock(config, { chainId: CHAIN_ID as never }),
        readContract(config, {
          address: v2.reused.ProcurementPolicy,
          abi: ProcurementPolicyAbi,
          functionName: "policy",
          chainId: CHAIN_ID as never,
        }),
        readContract(config, {
          address: registry,
          abi: RFQRegistryAbi,
          functionName: "qualifier",
          chainId: CHAIN_ID as never,
        }),
      ]);
      const now = Number(block.timestamp);
      setFacts({
        now,
        readAt: Date.now(),
        policy: {
          minBuyerStakeBps: Number(policy.minBuyerStakeBps),
          minDepositBps: Number(policy.minDepositBps),
        },
        v1Qualifier: qualifier as Address,
      });
      /*
       * The timetable is anchored on the PACK's closing date, not on this device's clock and not on
       * chain time either. Bidding closes when the published pack says it closes — that is the one
       * deadline, and it is not on this form — so what a preset still decides is how long after it
       * revealing and the award get. `applyPreset` keeps each gap and slides the pair.
       *
       * `pack` is null only while the page is refusing to publish at all, in which case this form
       * is not rendered; chain time is the fallback so the two fields are never left blank, and
       * `buildCreateParams` refuses the publish for the missing pack rather than for these dates.
       */
      setForm((f) =>
        f.deadlines.reveal
          ? f
          : {
              ...f,
              deadlines: applyPreset(preset.offsets, pack?.deadlineAt ?? now),
            },
      );
    } catch (e) {
      setFactsError(e instanceof Error ? e.message : String(e));
    }
  }, [config, registry, preset.offsets, pack?.deadlineAt]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!registry || !v2Contracts) {
    return (
      <div className="panel">
        <div className="head">
          Publish to Arc<span className="hint">unavailable</span>
        </div>
        <div className="note warn">
          No V2 registry is recorded for chain {CHAIN_ID}. The qualification-gated registry is
          deployed on Arc testnet (5042002) only, so nothing can be published from this build.
        </div>
      </div>
    );
  }

  /**
   * `refusal` carries a reason the server knows and this component cannot work out for itself —
   * today, that the request already has a recorded tender on this registry. It is checked before
   * `publishable` because it is the stronger statement: the request may be perfectly publishable
   * and still have nowhere for its link to go.
   */
  const blocked = refusal ?? publishable(request);
  if (blocked) {
    return (
      <div className="panel">
        <div className="head">
          Publish to Arc<span className="hint">not this request</span>
        </div>
        <div className="note warn">{blocked}</div>
      </div>
    );
  }

  const plan =
    facts && form.budget
      ? buildCreateParams({
          request,
          form,
          policy: facts.policy,
          v1Qualifier: facts.v1Qualifier,
          // Chain time plus however long this form has been open. The device's clock is a stopwatch
          // here and not a source: a machine minutes behind the network would otherwise keep
          // accepting a closing date the chain has already passed.
          chainNow: facts.now + Math.max(0, Math.floor((Date.now() - facts.readAt) / 1000)),
          pack,
        })
      : null;

  async function record(p: Published): Promise<boolean> {
    setPhase("recording");
    const input: RecordInput = {
      requestId: request.id,
      // Decimal strings: a uint256 must not cross this boundary as a JSON number.
      rfqId: p.rfqId.toString(),
      tenderId: p.tenderId === null ? null : p.tenderId.toString(),
      txHash: p.txHash,
      // The root this transaction actually committed, so the server can compare it against the
      // version that is current now. The form may have been open while an addendum landed.
      manifestRoot: p.manifestRoot,
    };
    const recorded = await recordPublishedRfqAction(input);
    if (!recorded.ok) {
      setMessage(recorded.error);
      setPhase("unrecorded");
      return false;
    }
    // A stale commitment is reported with the success, not instead of it: the tender is published
    // and recorded, and what is wrong cannot be retried.
    setPublished({ ...p, staleCommitment: recorded.staleCommitment });
    setPhase("done");
    router.refresh();
    return true;
  }

  async function run() {
    if (!address || !facts || !plan?.ok || !registry) return;
    setMessage(undefined);
    try {
      const { params, escrow, gate } = plan.plan;

      setPhase("permit");
      // One signature instead of a separate approve transaction, so posting a tender is a single
      // on-chain action. The registry is the spender and the value is exactly the escrow.
      const permit = await signUsdcPermit(config, {
        owner: address,
        spender: registry,
        value: escrow,
        chainId: CHAIN_ID,
      });

      setPhase("creating");
      const txHash = await writeContractAsync({
        address: registry,
        abi: RFQRegistryAbi,
        functionName: "createRFQWithPermit",
        args: [params, permit.deadline, permit.v, permit.r, permit.s],
        chainId: CHAIN_ID as never,
      });
      const receipt = await waitForTransactionReceipt(config, {
        hash: txHash,
        chainId: CHAIN_ID as never,
      });

      let rfqId: bigint;
      try {
        rfqId = rfqIdFromReceipt(receipt, registry, address);
      } catch (e) {
        // The money has moved and we cannot say which tender it moved into. Recording a guessed id
        // would be the one unrecoverable mistake on this path, so nothing is recorded and the hash
        // is handed over instead.
        setMessage(
          `${e instanceof RfqIdUnreadable ? e.message : String(e)}. The transaction is ${txHash}.`,
        );
        setPhase("unidentified");
        return;
      }

      let tenderId: bigint | null = null;
      let gateFailure: string | undefined;
      if (gate) {
        setPhase("gating");
        try {
          const gateTx = await writeContractAsync({
            address: registry,
            abi: CONCORDIUM_GATE_ABI,
            functionName: "requireConcordium",
            args: [rfqId],
            chainId: CHAIN_ID as never,
          });
          const gateReceipt = await waitForTransactionReceipt(config, {
            hash: gateTx,
            chainId: CHAIN_ID as never,
          });
          if (gateReceipt.status !== "success") throw new Error("the transaction reverted");
          // The qualifier scopes a qualification to the tender it was obtained for, and the RFQ id
          // is that scope.
          tenderId = rfqId;
        } catch (e) {
          gateFailure = describeTxError(e);
        }
      }

      const p: Published = {
        rfqId,
        txHash,
        tenderId,
        gateFailure,
        manifestRoot: params.metadataHash,
      };
      setPublished(p);
      await record(p);
    } catch (e) {
      setMessage(describeTxError(e));
      setPhase("failed");
    }
  }

  const busy =
    phase === "permit" || phase === "creating" || phase === "gating" || phase === "recording";
  const wrongChain = isConnected && walletChain !== CHAIN_ID;

  return (
    <div className="panel">
      <div className="head">
        Publish to Arc<span className="hint">{chain.name}</span>
      </div>

      <div className="note">
        This escrows the budget and your own stake in USDC before any supplier can bid, from your
        wallet. It is forward-only. While nobody has bid, the registry's own cancel returns the
        escrow to you — by the contract, not by us, and as a transaction you send yourself, because
        there is no cancel control anywhere in this application. Once a bid is committed the
        contract refuses to cancel at all.
      </div>

      {factsError && (
        <div className="note warn">
          The policy floors and the qualification hook could not be read from the chain
          ({factsError}), so nothing is offered here. Those figures decide what the contract accepts
          and are not guessed at.
        </div>
      )}

      {phase === "done" && published ? (
        <>
          <div className="note">
            <b>Published and recorded.</b> This request is now RFQ{" "}
            <b className="mono">{published.rfqId.toString()}</b> on {chain.name}.
            <br />
            <span className="mono-sm">{published.txHash}</span>
          </div>
          {published.gateFailure && (
            <div className="note warn">
              <b>The tender is open but not gated.</b> The qualification gate is a second
              transaction and it did not land: {published.gateFailure}. Any invited address can bid
              until it does, and the recorded link says so rather than claiming a gate that is not
              set.
            </div>
          )}
          {published.staleCommitment && (
            <div className="note warn" role="alert">
              <b>The tender committed to a superseded pack version.</b> {published.staleCommitment}
            </div>
          )}
        </>
      ) : phase === "unidentified" ? (
        <div className="note warn" role="alert">
          <b>The tender was created and we cannot say which one it is.</b> The escrow has been taken,
          so this is not a failure to publish — what failed is reading the RFQ number out of the
          transaction's own receipt. {message} Open it on the explorer to see which RFQ it created.
          <br />
          Nothing has been recorded here, deliberately: the alternative is guessing an id, and a
          link to the wrong tender would be shown as fact on the audit page.
        </div>
      ) : phase === "unrecorded" && published ? (
        <>
          <div className="note warn">
            <b>Published, but not recorded.</b> The transaction succeeded, so the escrow has been
            taken and the tender exists — this is not a failure to publish. What failed is this
            workspace writing down which tender it is: {message}
            <br />
            RFQ <b className="mono">{published.rfqId.toString()}</b> ·{" "}
            <span className="mono-sm">{published.txHash}</span>
            <br />
            Keep that id. Until it is recorded, the audit surface cannot name this tender, and
            nothing here will guess it.
          </div>
          <div className="panel-body">
            <button
              className="btn-primary"
              type="button"
              disabled={busy}
              onClick={() => void record(published)}
            >
              {busy ? "Recording…" : "Record it now"}
            </button>
            <span className="under-button">
              This sends no transaction and spends nothing: it only writes the link.
            </span>
          </div>
        </>
      ) : (
        <>
          <div className="form panel-body">
            <div className="field full">
              <label htmlFor="budget">Budget (USDC)</label>
              <input
                id="budget"
                value={form.budget}
                inputMode="decimal"
                placeholder="5.000000"
                onChange={(e) => set("budget", e.target.value)}
              />
              <span className="field-hint">
                Six decimal places. USDC is both the gas token and the settlement asset on Arc, and
                this figure is not ether-denominated.
              </span>
            </div>

            {/*
              BIDDING CLOSES IS SHOWN AND NOT ASKED, which is the one thing to understand about
              this form. The closing date lives in the published pack: it is hashed into the
              manifest root, it is what the public pack page prints, and an addendum is the
              instrument that moves it. It used to be typed here as well — and this is the field
              the contract enforces — so a buyer could escrow a tender that refused bids on a
              different date from the one every supplier had been shown, with nothing comparing
              the two. The field is gone rather than validated against the pack: a comparison
              leaves the same date typed twice and free to drift between the typing and the
              signing.
            */}
            <div className="field">
              <span className="field-label">Bidding closes</span>
              <b className="mono-sm">
                {pack === null ? "—" : toLocalInput(pack.deadlineAt)}
              </b>
              <span className="field-hint">
                From the document pack{pack === null ? "" : `, version ${pack.ordinal}`}, in this
                device's time zone — the date suppliers are shown and the date this tender will
                commit to on chain, which are now one date. To move it,
                issue an addendum on the document pack page. A tender already on chain cannot have
                it moved at all: the contract fixes the closing date when the tender is created.
              </span>
            </div>
            <div className="field">
              <label htmlFor="reveal">Revealing closes</label>
              <input
                id="reveal"
                type="datetime-local"
                value={form.deadlines.reveal}
                onChange={(e) =>
                  set("deadlines", { ...form.deadlines, reveal: e.target.value })
                }
              />
            </div>
            <div className="field">
              <label htmlFor="award">Award deadline</label>
              <input
                id="award"
                type="datetime-local"
                value={form.deadlines.award}
                onChange={(e) =>
                  set("deadlines", { ...form.deadlines, award: e.target.value })
                }
              />
            </div>
            <div className="field">
              <span className="field-hint">
                {facts
                  ? `Chain time when this form loaded: ${toLocalInput(facts.now)} local. These two dates are checked against the network's clock, not this device's, and both must fall after the pack's closing date.`
                  : "Reading the network's clock…"}
              </span>
            </div>

            <div className="field full">
              <label htmlFor="invitees">Invited supplier addresses</label>
              <textarea
                id="invitees"
                rows={3}
                value={form.invitees}
                placeholder="0x…  0x…"
                onChange={(e) => set("invitees", e.target.value)}
              />
              <span className="field-hint">
                The contract invites addresses; the workspace invites organisations. Nothing joins
                those lists for you — an invited organisation's wallet is its own data and is not
                readable from here — so these are pasted. Leaving this empty publishes a tender any
                address may bid on.
              </span>
            </div>

            {request.inviteOnly && (
              <label className="field full" htmlFor="publishPublicly">
                <input
                  id="publishPublicly"
                  type="checkbox"
                  checked={form.publishPublicly}
                  onChange={(e) => set("publishPublicly", e.target.checked)}
                />{" "}
                Publish as a public tender, even though this request is invite-only here
              </label>
            )}

            <label className="field full" htmlFor="gate">
              <input
                id="gate"
                type="checkbox"
                checked={form.concordiumGate}
                onChange={(e) => set("concordiumGate", e.target.checked)}
              />{" "}
              Only Concordium-verified suppliers may bid
            </label>
            <div className="field full">
              <span className="field-hint">
                Set by a second transaction immediately after the tender is created, because the
                contract takes this decision from the buyer rather than from a deployment-wide
                switch. Between the two the tender is open and ungated, and if the second one fails
                you will be told so.
                {facts?.v1Qualifier && facts.v1Qualifier !== "0x0000000000000000000000000000000000000000"
                  ? " This deployment also has the older per-address qualifier configured, so that flag is set too."
                  : " This deployment has no older per-address qualifier, so that flag is left off: asking for it would make the creation revert."}
              </span>
            </div>
          </div>

          {plan && !plan.ok && (
            <div className="note warn" role="alert">
              {plan.error}
            </div>
          )}

          {plan?.ok && (
            <>
              <div className="kv">
                <span>Budget escrowed</span>
                <b>{usdc(plan.plan.params.budget)}</b>
              </div>
              <div className="kv">
                <span>Your stake ({plan.plan.params.buyerStakeBps} bps, policy floor)</span>
                <b>{usdc(plan.plan.stake)}</b>
              </div>
              <div className="kv">
                <span>You will sign a permit for</span>
                <b>{usdc(plan.plan.escrow)}</b>
              </div>
              <div className="kv">
                <span>Deposit each bidder posts</span>
                <b>{usdc(plan.plan.deposit)}</b>
              </div>
              <div className="kv">
                <span>Who may bid</span>
                <b>
                  {plan.plan.isPublic
                    ? "any address"
                    : `${plan.plan.inviteeCount} invited address${plan.plan.inviteeCount === 1 ? "" : "es"}`}
                  {plan.plan.gate ? " · Concordium-verified only" : ""}
                </b>
              </div>
              {/*
                The ordinal is shown, not just the root, because a buyer cannot read a hash and
                check it is the right one — and the version is the thing that can be wrong. An
                addendum issued in another tab mints a new version while this form sits open, and
                the tender would commit to the one this page loaded. A number beside the root is
                what makes that visible to a human before they sign.
              */}
              <div className="kv">
                <span>Commits to pack version</span>
                <b>{pack === null ? "—" : pack.ordinal}</b>
              </div>
              <div className="kv">
                <span>That version's root</span>
                <b className="mono-sm">{plan.plan.params.metadataHash}</b>
              </div>
              <div className="kv">
                <span>Pack address on chain</span>
                <b className="mono-sm">
                  {pack === null || pack.address.uri === null
                    ? "none — see the note beside this"
                    : pack.address.uri}
                </b>
              </div>
              <div className="note">
                That root is one hash over the pack's effective documents, its closing date and the
                scoring rubric. It is what a bid cites, so afterwards "which version did this bid
                price?" is a string comparison rather than your word against a supplier's. The
                address beside it is a convenience and the root is the commitment — which is why a
                tender with no public address carries the root and no url, rather than one that
                would resolve to a page saying no such tender exists.
              </div>
              <div className="note">
                If somebody issues an addendum on this request while this page is open, the version
                above stops being the current one and this form will not know. Reload before you
                sign if that is possible here; the recording step checks afterwards and will tell
                you if it happened.
              </div>
            </>
          )}

          <div className="panel-body">
            {!isConnected ? (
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
            ) : wrongChain ? (
              <button
                className="btn-primary"
                type="button"
                onClick={() => switchChain({ chainId: CHAIN_ID as never })}
              >
                Switch to {chain.name}
              </button>
            ) : (
              <button
                className="btn-primary"
                type="button"
                disabled={busy || !plan?.ok || !facts}
                onClick={() => void run()}
              >
                {phase === "permit" && "Sign the permit in your wallet…"}
                {phase === "creating" && "Creating the tender on Arc…"}
                {phase === "gating" && "Setting the qualification gate…"}
                {phase === "recording" && "Recording the link…"}
                {(phase === "idle" || phase === "failed") &&
                  (plan?.ok ? `Publish and escrow ${usdc(plan.plan.escrow)}` : "Publish to Arc")}
              </button>
            )}
            <span className="under-button">
              Your wallet signs. Nothing is published until you approve it there, and this
              application never holds a key.
            </span>
          </div>

          {phase === "failed" && (
            <div className="note warn" role="alert">
              <b>Nothing was published.</b> {message}
            </div>
          )}
        </>
      )}
    </div>
  );
}
