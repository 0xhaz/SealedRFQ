/**
 * Turning a workspace request into the parameters `QualifiedRFQRegistryV2` will accept.
 *
 * Kept separate from the component that signs, and pure, because every refusal in here is a
 * refusal the buyer would otherwise have paid gas to discover. The contract's `_validate` and
 * `ProcurementPolicy.checkCreate` are the authority; this mirrors them so a doomed transaction is
 * never signed, and it must never be *looser* than they are.
 *
 * Two things are deliberately not hidden behind a default:
 *
 *   - Money. USDC on Arc is both the gas token and the settlement asset and it has six decimals,
 *     so every figure here is 6-decimal integer USDC. `parseEther` would be out by a factor of
 *     10^12 and would escrow a million times the budget a buyer typed.
 *   - The invite list. The workspace invites *organisations*; the contract invites *addresses*, and
 *     those are different lists that nothing in this schema joins — an invited organisation's
 *     wallet belongs to that organisation and row-level security rightly will not show it to the
 *     buyer. So an empty on-chain list means a public tender, and publishing a workspace-private
 *     request as a public tender is made an explicit act rather than a default.
 */
import { STANDARD_RUBRIC, hashScoringRubric } from "@sealedrfq/shared";
import { type Address, type Hex, parseUnits, toHex } from "viem";
import { type Deadlines, checkDeadlines, toUnix } from "../deadlines";
import { hashText } from "../docHash";
import { MAX_INVITEES, parseInvitees } from "../invitees";

export const USDC_DECIMALS = 6;
const BPS = 10_000n;

/**
 * V2's own switch, which is not in the V1 ABI in `@sealedrfq/shared`.
 *
 * It is a separate transaction from the creation by design — the buyer owns the decision, so the
 * contract takes it from the buyer rather than from a deployment-wide setting — which means there
 * is a window in which the tender exists and is ungated. The flow says so instead of pretending the
 * two writes are one.
 */
export const CONCORDIUM_GATE_ABI = [
  {
    type: "function",
    name: "requireConcordium",
    inputs: [{ name: "rfqId", type: "uint256" }],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "requiresConcordium",
    inputs: [{ name: "rfqId", type: "uint256" }],
    outputs: [{ type: "bool" }],
    stateMutability: "view",
  },
] as const;
const UINT128_MAX = (1n << 128n) - 1n;

/** MIN_DELIVERY_SECONDS / the acceptance floor in `RFQRegistry._validate`. */
export const MIN_DELIVERY_SECONDS = 300;
export const MIN_ACCEPTANCE_SECONDS = 60;

/** The RFQParams tuple, in the types viem needs for the ABI's uint128/uint16/uint32 fields. */
export type RfqCreateParams = {
  rubricHash: Hex;
  metadataHash: Hex;
  category: Hex;
  region: Hex;
  budget: bigint;
  depositAmount: bigint;
  buyerStakeBps: number;
  bidDeadline: bigint;
  revealDeadline: bigint;
  awardDeadline: bigint;
  retentionBps: number;
  deliveryWindow: number;
  acceptanceWindow: number;
  transitWindow: number;
  bidMode: number;
  milestoneBps: number[];
  requiresProposal: boolean;
  invitees: Address[];
  requiresQualification: boolean;
  metadataURI: string;
};

export type PublishRequest = {
  id: string;
  title: string;
  type: string;
  status: string;
  inviteOnly: boolean;
};

export type PolicyFloors = { minBuyerStakeBps: number; minDepositBps: number };

export type PublishForm = {
  budget: string;
  deadlines: Deadlines;
  deliveryWindowSeconds: number;
  acceptanceWindowSeconds: number;
  /** Pasted supplier addresses, in whatever shape they were copied. */
  invitees: string;
  /** Only Concordium-verified suppliers may bid on this tender. */
  concordiumGate: boolean;
  /** Ticked to confirm an empty invite list is meant as a public tender. */
  publishPublicly: boolean;
};

export type PublishInput = {
  request: PublishRequest;
  form: PublishForm;
  policy: PolicyFloors;
  /**
   * The V1 `qualifier` hook's address as the registry reports it, or null when unset.
   *
   * V2 does not use it — its gate is `requireConcordium(rfqId)` — and `_validate` reverts with
   * `QualifierNotSet` if `requiresQualification` is asked for while this is the zero address. So
   * the buyer's one procurement decision is mapped onto whichever gates the deployment actually
   * has, rather than onto a flag that would refuse the creation outright.
   */
  v1Qualifier: Address | null;
  /** Chain time, not the browser's: a clock that is behind offers a deadline already past. */
  chainNow: number;
};

export type PublishPlan = {
  params: RfqCreateParams;
  /** The buyer's own stake, as the contract will compute it from `buyerStakeBps`. */
  stake: bigint;
  /** budget + stake: what is escrowed, and what the permit must authorise. */
  escrow: bigint;
  deposit: bigint;
  /** Whether a second `requireConcordium` transaction follows the creation. */
  gate: boolean;
  inviteeCount: number;
  /** True when the tender will be open to any bidder. */
  isPublic: boolean;
};

export type PublishBuild = { ok: true; plan: PublishPlan } | { ok: false; error: string };

const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * USDC as the buyer typed it, in 6-decimal integer units.
 *
 * Rejects a seventh decimal rather than truncating it. `parseUnits` would silently drop it, and a
 * budget of 1.0000001 quietly becoming 1.000000 is a figure the buyer never agreed to.
 */
export function parseUsdc(text: string): bigint | null {
  const t = text.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(t)) return null;
  const value = parseUnits(t, USDC_DECIMALS);
  if (value <= 0n || value > UINT128_MAX) return null;
  return value;
}

/**
 * What the on-chain record commits to: this workspace request, by id and title.
 *
 * The chain cannot hold the request, so it holds a digest of which request this is. That makes the
 * link checkable in one direction — anyone shown the request can recompute the hash the tender
 * carries — which is strictly more than a tender with a zero metadata hash offers.
 */
export const requestCommitment = (requestId: string, title: string) =>
  `sealedrfq.request.v1\n${requestId}\n${title}`;

/**
 * The rubric hash for a request with no published rubric.
 *
 * Not zero and not a rubric. The award path only requires that the same value is handed back, so a
 * placeholder does not weaken anything; what it must not do is read as a published scoring rubric,
 * which is why it names itself as absent and the page says so in words.
 */
/**
 * The rubric a published tender commits to.
 *
 * This used to be `hashText("sealedrfq.rubric.absent.v1\n" + requestId)` — a hash of a placeholder,
 * on the reasoning that a request carries no rubric so there is nothing honest to commit to. The
 * reasoning was right and the consequence was not: the evaluator verifies by hashing what it
 * scored with and comparing, a placeholder matches nothing, so `verified` came back false, no
 * winner was recommended, and `award` reverted on the missing attestation. Every tender the
 * application published could be bid on and revealed and then had no exit but `closeNoAward`.
 *
 * A tender now commits to the standard weights the scorer actually applies, imported from the one
 * place they are defined. That is a real commitment: anyone can recompute the hash from the
 * published criteria and check the tender was scored against what it said it would be.
 *
 * It is still not per-tender criteria. `requests` has no rubric to carry, so every tender commits
 * to the same weights, and the publish page says so rather than implying the buyer chose them.
 */
export const publishedRubric = () => STANDARD_RUBRIC;

/** bytes32 label, as `lib/rfq.ts`'s `decodeLabel` reads them back. */
const label = (text: string) => toHex(text.slice(0, 31), { size: 32 });

/**
 * A request this application will publish at all.
 *
 * An RFI is excluded on purpose: it takes no deposit, escrows nothing and awards nothing, and the
 * people who answered it did so knowing that. Publishing one as a funded tender would hold them to
 * a document they were told was not binding. A draft is excluded because it is not yet a tender
 * anyone was invited to, and a closed or converted one because its answers are already in.
 */
export function publishable(request: PublishRequest): string | null {
  if (request.type === "RFI") {
    return "An RFI gathers information and binds nobody, so it is not published as a funded tender. Convert it to an RFQ first.";
  }
  if (request.status !== "open") {
    return `This request is ${request.status}. Only an open request is published, so that the tender on chain and the request suppliers can answer are the same thing.`;
  }
  return null;
}

export function buildCreateParams(input: PublishInput): PublishBuild {
  const { request, form, policy, chainNow } = input;

  const blocked = publishable(request);
  if (blocked) return { ok: false, error: blocked };

  const budget = parseUsdc(form.budget);
  if (budget === null) {
    return {
      ok: false,
      error:
        "Enter the budget in USDC, with at most six decimal places — USDC on Arc has six, and a seventh cannot be escrowed.",
    };
  }

  const stakeBps = policy.minBuyerStakeBps;
  if (stakeBps > 5000) {
    return {
      ok: false,
      error: `The policy contract demands a buyer stake of ${stakeBps} basis points, which the registry refuses as above 50%. Nothing can be published until the policy is changed.`,
    };
  }
  const stake = (budget * BigInt(stakeBps)) / BPS;

  // The policy's deposit floor is a share of the award price, which can never exceed the budget, so
  // a share of the budget always satisfies it. The contract separately refuses a zero deposit, so a
  // share that rounds away becomes the smallest unit rather than nothing.
  const share = (budget * BigInt(policy.minDepositBps)) / BPS;
  const deposit = share > 0n ? share : 1n;

  const dateError = checkDeadlines(form.deadlines, chainNow);
  if (dateError) return { ok: false, error: dateError };

  if (form.deliveryWindowSeconds < MIN_DELIVERY_SECONDS) {
    return { ok: false, error: "The delivery window must be at least 5 minutes." };
  }
  if (form.acceptanceWindowSeconds < MIN_ACCEPTANCE_SECONDS) {
    return { ok: false, error: "The acceptance window must be at least 1 minute." };
  }

  const invited = parseInvitees(form.invitees);
  if (invited.invalid.length > 0) {
    return {
      ok: false,
      error: `Not an address: ${invited.invalid.slice(0, 3).join(", ")}. An invited supplier is a wallet address, because that is what the contract checks when a bid arrives.`,
    };
  }
  if (invited.tooMany) {
    return {
      ok: false,
      error: `The contract takes at most ${MAX_INVITEES} invited addresses at creation. Publish with the first ${MAX_INVITEES} and add the rest afterwards.`,
    };
  }
  const isPublic = invited.addresses.length === 0;
  if (isPublic && request.inviteOnly && !form.publishPublicly) {
    return {
      ok: false,
      error:
        "This request is invite-only in the workspace, and the on-chain invite list is empty — which publishes a tender any address may bid on. The workspace invites organisations and the contract invites addresses; nothing joins those two lists for you. Paste the suppliers' addresses, or confirm that a public tender is intended.",
    };
  }

  // The two gates are independent. V2's is a second transaction; V1's flag is set only where the
  // hook it depends on exists, since asking for it without one reverts the creation.
  const v1QualifierSet = Boolean(input.v1Qualifier) && input.v1Qualifier !== ZERO;

  return {
    ok: true,
    plan: {
      stake,
      escrow: budget + stake,
      deposit,
      gate: form.concordiumGate,
      inviteeCount: invited.addresses.length,
      isPublic,
      params: {
        rubricHash: hashScoringRubric(STANDARD_RUBRIC),
        metadataHash: hashText(requestCommitment(request.id, request.title)),
        category: label(request.type.toLowerCase()),
        region: label("global"),
        budget,
        depositAmount: deposit,
        buyerStakeBps: stakeBps,
        bidDeadline: BigInt(toUnix(form.deadlines.bid) ?? 0),
        revealDeadline: BigInt(toUnix(form.deadlines.reveal) ?? 0),
        awardDeadline: BigInt(toUnix(form.deadlines.award) ?? 0),
        retentionBps: 0,
        deliveryWindow: form.deliveryWindowSeconds,
        acceptanceWindow: form.acceptanceWindowSeconds,
        // Zero leaves release timing exactly as it is for a deliverable that is a file.
        transitWindow: 0,
        // Sealed: the mode that carries the integrity claim this product is about.
        bidMode: 0,
        milestoneBps: [10_000],
        // An RFP is the request type that demands a proposal document, not just a price.
        requiresProposal: request.type === "RFP",
        invitees: invited.addresses,
        requiresQualification: form.concordiumGate && v1QualifierSet,
        metadataURI: "",
      },
    },
  };
}
