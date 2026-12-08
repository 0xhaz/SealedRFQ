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
  /**
   * The request's published pack, or null when it has none.
   *
   * Null is a refusal and not a default. See `buildCreateParams`.
   */
  pack: PublishPack | null;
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
 * The published document pack this tender commits to, as the publish page reads it.
 *
 * `manifestRoot` is the current version's root out of `pack_versions`, where `assertPrefixedSha256`
 * has already proved its shape and `buildManifest` has already lowercased the hashes under it. It
 * is passed through to `metadataHash` verbatim: a second normalisation here would be a second
 * boundary with its own opinion, and the value a supplier compares against is the one the database
 * holds.
 */
export type PublishPack = {
  manifestRoot: Hex;
  /**
   * The scoring rubric hash THIS PACK VERSION COMMITTED, which is the one the chain must commit too.
   *
   * THE SAME CLASS OF BUG `deadlineAt` BELOW WAS ADDED TO FIX, and it was live for the same reason.
   * `publishPack` hashes the rubric into `manifestRoot`, so bidders price against it; the create
   * parameters separately computed `hashScoringRubric(STANDARD_RUBRIC)`; and nothing compared the
   * two. They agreed only because both hardcoded the same constant — so the moment a tender carried
   * a rubric of its own, the pack would commit one hash and the chain another, and the evaluator
   * (which verifies against the CHAIN's) would report "the criteria could not be confirmed" on a
   * tender whose criteria were published correctly.
   *
   * One value, read from the version the buyer is publishing, exactly as `bidDeadline` is.
   */
  rubricHash: Hex;
  /** Which version that root belongs to, so the buyer can see what they are signing. */
  ordinal: number;
  /** Where that pack is served, or why it is served nowhere. */
  address: PackAddress;
  /**
   * The closing date this version commits to, in unix seconds — and the only closing date there is.
   *
   * THE ONE DEADLINE, which is the fix this field exists for. `pack_versions.deadline_at` is hashed
   * into `manifestRoot` and is what a supplier reads on the public pack page as "Bidding closes".
   * `RfqCreateParams.bidDeadline` is what ends `Phase.Bidding` in `RFQBase`, and `SealedBid`
   * requires that phase to accept a bid. Those were two separate inputs — one published, one typed
   * on the publish form — and nothing compared them, so a tender could advertise one closing date
   * and refuse bids at another, with escrowed money behind it. `bidDeadline` is now this value.
   *
   * Unix seconds rather than a `Date`, because this type crosses into a client component and
   * because the contract's field is a `uint256` of exactly this. The page converts once, from the
   * instant the database holds.
   */
  deadlineAt: number;
};

/** Why a tender carries no pack address. Two causes, and they are not interchangeable. */
export type NoPackAddress =
  /** The request is invite-only here, so 0026's public gate admits nobody to its pack page. */
  | "invite-only"
  /** No site origin is configured, so there is no host this build can honestly name. */
  | "origin-unset";

/**
 * An address, or the reason there is none — carried, not inferred from an empty string.
 *
 * The cause travels with the value because there are two causes and a reader of `""` cannot tell
 * them apart. The publish page states the cause to a buyer about to escrow money, and a page that
 * derived "invite-only" from an empty string would state the wrong one the moment the other cause
 * occurred. That is the same mistake as `form.get("type") === "RFQ" ? "RFQ" : "RFI"`, which this
 * repo shipped: a value standing in for a decision that was never actually made.
 */
export type PackAddress = { uri: string; absent?: never } | { uri: null; absent: NoPackAddress };

/**
 * The configured origin, or null when there is not one — never a guess.
 *
 * `NEXT_PUBLIC_SITE_URL` is the same variable `app/layout.tsx:57` resolves `metadataBase` from, and
 * deliberately not a second variable: two origins would eventually disagree and the one that
 * reached the chain would be the one nobody noticed was wrong.
 *
 * WHAT IS NOT SHARED IS THAT CALL SITE'S TOLERANCE FOR THE VARIABLE BEING UNSET. `layout.tsx` falls
 * back to `https://www.sealedrfq.com`, and for `metadataBase` that is the right trade: a wrong
 * Open Graph origin is a bad preview card, fixed by a redeploy. `metadataURI` is immutable contract
 * storage attached to escrowed money. A build with no origin configured — which is this repo today,
 * since `apps/web/.env.local` does not set it — would otherwise write `https://www.sealedrfq.com/tender/<id>`
 * onto a public chain for a tender that exists only in a developer's database, and that url 404s
 * there. A 404 on that route is this system's answer for *no such tender*, so guessing the host
 * produces exactly the false statement `publicPackUri` exists to avoid, just by a different route.
 *
 * So an unset variable refuses the *guess*, not the publish: no url, the root committed as always.
 * Blocking a funded tender over a convenience field would be the wrong trade in the other direction.
 *
 * Note for whoever configures a deployment: `NEXT_PUBLIC_*` is inlined at build time, so setting
 * this only in a runtime environment leaves the client bundle without it. The page reads it on the
 * server and passes the result down, so the server's answer is the one that reaches the chain — but
 * a deployment that wants a url on chain must set this at build time.
 */
export function siteOrigin(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;

  /*
   * Refused, every one of these, rather than carried onto a chain:
   *
   *   - Internal whitespace or a control character. `new URL` *silently deletes* a tab, newline or
   *     carriage return anywhere in the input — `https://x.com/a\nb` parses to `https://x.com/ab`
   *     with no complaint — and percent-encodes a space. A value that has to be repaired to be a
   *     url is a value this code does not understand, and guessing at the repair is the thing this
   *     whole function exists not to do.
   *   - Anything that is not literally `scheme://host…`. `https:/x.com` (one slash) and
   *     `http:example.com` (none) both parse, because the WHATWG parser is forgiving about special
   *     schemes. They parse to something plausible, which is worse than failing: a deployer who
   *     typed one of those made a mistake, and the right answer to a mistake in immutable storage
   *     is silence.
   *   - Credentials. `https://u:p@x.com` keeps `u:p@` in `href`, so a deployment with a password
   *     in this variable would publish it, permanently, to everyone.
   *   - A query or a fragment. `https://x.com?a=1` would be joined to `https://x.com?a=1/tender/<id>`,
   *     where the request id is part of the query string and the path is `/`. Not a pointer to
   *     anything.
   */
  if (/\s/.test(trimmed)) return null;
  // The rest of the C0 range and DEL, by code point rather than as a regex range: a literal
  // control character inside a pattern is exactly what a linter should object to, and it did.
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) as number;
    if (code < 0x20 || code === 0x7f) return null;
  }
  if (!/^https?:\/\/[^/?#]/.test(trimmed)) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.search !== "" || url.hash !== "") return null;

  /*
   * Rebuilt from the parsed parts rather than echoed back, so what reaches the chain is the
   * normalised form — lower-cased host, default port dropped — and cannot carry anything the checks
   * above did not look at. A base path is kept, because a deployment served under `/procurement`
   * has its pack page there and `url.origin` alone would point at a host serving something else;
   * trailing slashes go so the joined path never doubles one.
   */
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export const PACK_PAGE_ORIGIN = siteOrigin(process.env.NEXT_PUBLIC_SITE_URL);

/**
 * Where this request's **notice** is served to a reader with no account — or null, when nowhere is.
 *
 * It said "pack", which stopped being true in 0031. The url points at `/tender/<id>`, and that page
 * serves the tender's own facts, its published version history and its addenda to anybody; the
 * documents and the clarification register are served to the companies registered on the tender and
 * are not on it. The gate below is unchanged — `app.pack_is_public` is still what decides whether
 * there is anything there at all — so this is a correction to what the url *reaches*, not to when it
 * exists. The publish page states the same thing to the buyer beside the `metadataURI`.
 *
 * ABSOLUTE, NOT RELATIVE. `metadataURI` goes into contract storage and into the `RFQCreated` event,
 * and it is read by indexers and by people who have never seen this application and have no idea
 * which host it runs on. `/tender/<id>` resolves against whatever origin the reader happens to be
 * on, which for a chain reader is no origin at all. A pointer a stranger cannot follow is not a
 * pointer, so the origin travels with it.
 *
 * NULL FOR AN INVITE-ONLY REQUEST, AND THIS IS THE DECISION TO ARGUE WITH. Migration 0026's
 * `app.pack_is_public` admits a pack to a sessionless reader on two terms: the request is not
 * invite-only, and a version is published. `publishPack` supplies the second. `requests.invite_only`
 * defaults to true and nothing in the application sets it false, so today `/tender/<id>` is a 404
 * for every tender — including for an invited supplier holding an account, because that route is
 * gated on the tender being open rather than on the reader being invited.
 *
 * ONE RULE, TWO DEFINITIONS, AND THIS IS THE COPY. The first term of that gate is restated here in
 * TypeScript; the caller supplies the second by building a `PublishPack` only where a version
 * exists. Read `0026_public_pack_read.sql`'s "TWO MECHANISMS, ONE RULE" block before changing
 * either end — it is the authority, this is a mirror of it, and the mirror writes permanent
 * on-chain data. The proper fix is one predicate in `packages/db` that *calls*
 * `app.pack_is_public` rather than re-stating it (a TypeScript restatement located in `packages/db`
 * would still be two definitions); that is held for the whole-branch review, which is also holding
 * the `invite_only` retraction question on the same gate. Until then: if that function's terms
 * change, this comment and this function change with them, and the failure mode of forgetting is a
 * url on a public chain that resolves for nobody, or an omission that was never necessary.
 *
 * A 404 there is also the answer for a request id that matches nothing, which is deliberate (the
 * four absent states are made indistinguishable so that an unannounced tender's existence is not
 * leaked). So an on-chain url that resolves to one would be the chain saying "no such tender" about
 * a tender that is real, published and funded — a worse statement than saying nothing. `metadataHash`
 * is the commitment and the url is the convenience; the commitment is made either way, and the
 * convenience is offered only where it works. The publish page says which of the two happened in
 * words, so a buyer is never surprised by it afterwards.
 *
 * It reads `request.inviteOnly` and not the on-chain invite list: ticking "publish as a public
 * tender" empties the contract's invitee array and changes nothing 0026 looks at.
 *
 * `origin` is a parameter with a default so a test can exercise both branches of a build-time
 * constant; every caller in the application takes the default.
 */
export function publicPackUri(
  request: PublishRequest,
  origin: string | null = PACK_PAGE_ORIGIN,
): PackAddress {
  // Invite-only first, because it is the stronger absence: configuring an origin would not make
  // this pack page serve anybody.
  if (request.inviteOnly) return { uri: null, absent: "invite-only" };
  if (origin === null) return { uri: null, absent: "origin-unset" };
  return { uri: `${origin}/tender/${request.id}` };
}

/**
 * The version a tender commits to: the highest ordinal, which is `matchManifest`'s `current`.
 *
 * Pure, and here rather than inline in the page, because this is the rule that decides which
 * permanent root is written to a chain and its failure is silent — a tender committing to a
 * superseded version looks exactly like one committing to the right one. `packVersions` already
 * returns `ORDER BY ordinal`, so taking the last element would work today; it would also mean the
 * commitment depended on a clause in a different package staying as it is. The maximum is picked
 * explicitly for the same reason `matchManifest` picks its `current` that way.
 *
 * Generic over `{ ordinal: number }` rather than typed to `PackVersion` so this module stays free
 * of a database import — it is bundled into a client component.
 */
export function currentPackVersion<V extends { ordinal: number }>(versions: V[]): V | null {
  return versions.reduce<V | null>(
    (best, v) => (best === null || v.ordinal > best.ordinal ? v : best),
    null,
  );
}

/** Which of the three refusals applies to this request, if any. */
export type PublishRefusal = {
  reason: "republished" | "unpublishable" | "no-pack";
  error: string;
};

/**
 * The missing-pack sentence, named once.
 *
 * `buildCreateParams` and `publishRefusal` both say it, because one enforces and the other decides
 * what the page renders, and two copies of a sentence this specific would eventually differ in the
 * one detail a buyer needed.
 */
export const NO_PACK =
  "This request has no published document pack, and a tender commits to its pack. Assemble the documents on the request's document pack page and publish the pack first; the tender then carries that version's manifest root, which is what a bid cites and what proves afterwards what suppliers were asked to price.";

/**
 * The one definition of why a request cannot be published, in the order a buyer needs to hear it.
 *
 * It is one function because the publish page, the control inside it and `buildCreateParams` were
 * each deciding this separately, and they disagreed: the page rendered "assemble and publish the
 * document pack", with a link, *above* a control that was refusing for a different reason. An RFI
 * has no pack and never needs one, so that buyer was sent to do work that still would not let them
 * publish. A reason, not just a sentence, so the page can ask whether the missing pack is the
 * *operative* refusal before offering the way out of it.
 *
 * The order is the argument. Already-published-on-this-registry is first because it is the
 * strongest statement — the request may be perfectly publishable and still have nowhere for its
 * link to go. `publishable` is second because an RFI or a draft is not a tender at all. The missing
 * pack is last, and it is the only one of the three a buyer can act on.
 */
export function publishRefusal(input: {
  request: PublishRequest;
  /** The RFQ id this request already holds on this registry, or null. */
  republishedAs: string | null;
  hasPack: boolean;
}): PublishRefusal | null {
  if (input.republishedAs !== null) {
    return {
      reason: "republished",
      error: `This request is already published on this registry as RFQ ${input.republishedAs}. Publishing again would escrow a second budget against a tender nothing here could record, so it is not offered.`,
    };
  }
  const unpublishable = publishable(input.request);
  if (unpublishable !== null) return { reason: "unpublishable", error: unpublishable };
  if (!input.hasPack) return { reason: "no-pack", error: NO_PACK };
  return null;
}

/** The one shape a bytes32 pack root may have. Refused, never coerced into. */
const PACK_ROOT = /^0x[0-9a-fA-F]{64}$/;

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
  const { request, form, policy, chainNow, pack } = input;

  /*
   * NO PACK, NO TENDER — and this is stricter than the flow used to be, on purpose.
   *
   * `metadataHash` used to be a hash over the request's id and title, and `metadataURI` the empty
   * string. A tender therefore committed to its own name and to no documents: the pack could be
   * re-typed after bidding opened and nothing on chain would disagree, which is the gap the
   * architecture audit ranked highest and the one this sub-project exists to close. The spec's
   * migration note settles what to do about a request with no pack — "the publish flow reports that
   * rather than inventing one" — so there is nothing to fall back to and no placeholder to invent.
   *
   * The refusal names the instrument and where it is, because a refusal a buyer cannot act on is a
   * dead end; the publish page withholds the control outright and links there.
   *
   * The sentence is `NO_PACK` — the same constant `publishRefusal` hands the page — so the page's
   * words and this function's words cannot drift apart. The *check* is still written out here
   * rather than delegated: one rule, one place that enforces it, so a mutation of this line cannot
   * be masked by a second layer refusing for the same reason.
   */
  const unpublishable = publishable(request);
  if (unpublishable !== null) return { ok: false, error: unpublishable };

  if (pack === null) return { ok: false, error: NO_PACK };

  if (!PACK_ROOT.test(pack.manifestRoot)) {
    return {
      ok: false,
      error: `The pack's manifest root is not a 32-byte hash ("${pack.manifestRoot}"), so nothing here will put it on chain as one. Re-publish the pack, or report this: the root is read straight out of \`pack_versions\`, which already refuses any other shape.`,
    };
  }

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

  /*
   * The pack's closing date, checked as a number before it is trusted as one.
   *
   * `checkDeadlines` refuses anything at or before `chainNow`, which covers zero and a negative —
   * but not `NaN`, which compares false against every bound and would slip through to
   * `BigInt(NaN)` and throw inside a component that is mid-publish. A guard rather than a `?? 0`
   * default, because this value is going into immutable contract storage: there is nothing honest
   * to fall back to, and the pack page is where it is corrected.
   */
  if (!Number.isInteger(pack.deadlineAt)) {
    return {
      ok: false,
      error: `The pack version's closing date did not arrive as an instant ("${String(pack.deadlineAt)}"), so nothing here will put it on chain as one. Reload this page; if it persists, report it — the value is read straight out of \`pack_versions\`.`,
    };
  }

  const dateError = checkDeadlines(form.deadlines, chainNow, pack.deadlineAt);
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
        // What the pack committed, not a constant recomputed here. See `PublishPack.rubricHash`.
        rubricHash: pack.rubricHash,
        // The pack's root, verbatim: the effective documents, the closing date and the rubric in
        // one hash. Not a digest of the request's name, which committed to no documents at all.
        metadataHash: pack.manifestRoot,
        category: label(request.type.toLowerCase()),
        region: label("global"),
        budget,
        depositAmount: deposit,
        buyerStakeBps: stakeBps,
        /*
         * THE PACK'S CLOSING DATE, NOT A SECOND ONE. This used to be
         * `BigInt(toUnix(form.deadlines.bid) ?? 0)` — a date the buyer typed on this form, which is
         * the date the contract enforces, beside a date the buyer typed on the pack page, which is
         * the date the pack commits to and a supplier is shown. Nothing compared them. See
         * `PublishPack.deadlineAt`.
         */
        bidDeadline: BigInt(pack.deadlineAt),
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
        // Empty is the honest value where no url resolves, not a default. `publicPackUri` says why,
        // and `pack.address.absent` says which of the two reasons applied.
        metadataURI: pack.address.uri ?? "",
      },
    },
  };
}
