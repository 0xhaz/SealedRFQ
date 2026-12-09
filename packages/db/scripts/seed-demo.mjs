/**
 * Fill the development workspace and Arc testnet with a tender in every phase, so the UI has
 * something to show.
 *
 * UNTRACKED AND DISPOSABLE. This is a demo fixture, not part of the product. Delete it freely.
 *
 * WHY THE CHAIN IS INVOLVED AT ALL. `requests.status` is draft/open/closed/converted/cancelled and
 * nothing else; the phases a buyer actually talks about — Bidding, Reveal, Award, Awarded, NoAward,
 * Cancelled — are derived from `block.timestamp` in `RFQBase._phase`. No row in Postgres can
 * produce them. And `v2Contracts` is `BY_CHAIN[CHAIN_ID] ?? null` with only 5042002 registered, so
 * the local anvil chain cannot drive the V2 bidding surfaces either. Real testnet transactions are
 * the only way to see these states.
 *
 * WHY IT GOES THROUGH THE APPLICATION'S OWN WRITE PATHS. Every row here is written by the function
 * the product uses — `createRequest`, `publishPack`, `issueAddendum`, `invite`, `acknowledgePack`,
 * `askClarification`, `recordChainTender`. Hand-written INSERTs would have to reproduce the pack
 * manifest hash, the ordinal bookkeeping and the row-level-security predicates, and a fixture that
 * reproduces those is a fixture that can disagree with them. Nothing here is INSERTed directly.
 *
 * WHY THE DEADLINES ARE MINUTES AND NOT DAYS. `RFQRegistry._validate` constrains only the ORDER of
 * the three deadlines and that the first is in the future — there is no minimum window — and
 * `PRIVATE_POLICY.minTenderDays` is null, so `publishPack` accepts a closing date minutes away.
 * That is what lets a whole lifecycle run in about eleven minutes instead of a week. A live chain
 * cannot be warped, so the stages below wait on the chain's own clock.
 *
 *   STAGE=db      requests, packs, addenda, invitations, clarifications, wallet links   (instant)
 *   STAGE=create  create every tender on QualifiedRFQRegistryV2 and record the links    (~2 min)
 *   STAGE=commit  place the sealed bids that have to land before the bid deadlines       (~1 min)
 *   STAGE=reveal  reveal the bids whose tenders have reached the reveal phase            (waits)
 *   STAGE=award   attest an AWARD_RECOMMENDATION and award one tender                    (waits)
 *   STAGE=deliver deliver and accept every milestone, then withdraw the credits        (~2 min)
 *   STAGE=status  print what the chain and the database currently say
 *
 * Every stage is resumable and idempotent: it reads what already exists and leaves it alone. State
 * carries between stages in `seed-demo-state.json` beside this file.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AgenticCommerceAbi,
  AttestationLogAbi,
  RFQRegistryAbi,
  SealedRFQAdapterAbi,
  hashScoringRubric,
} from "@sealedrfq/shared";
import {
  http,
  createPublicClient,
  createWalletClient,
  defineChain,
  fallback,
  formatUnits,
  parseAbi,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { pool, withTenant, withUser } from "@sealedrfq/db";
import { recordChainTender } from "@sealedrfq/db/chainTenders";
import { upsertMembership, upsertOrganization, upsertUser } from "@sealedrfq/db/identity";
import { acknowledgePack, recordDownload } from "@sealedrfq/db/packAccess";
import {
  answerClarification,
  askClarification,
  publishClarifications,
} from "@sealedrfq/db/packClarifications";
import { addPackDocument, issueAddendum, publishPack } from "@sealedrfq/db/packs";
import { registerInterest } from "@sealedrfq/db/participation";
import { createRequest, invite, setStatus } from "@sealedrfq/db/requests";
import { setListing, updateCompanyProfile } from "@sealedrfq/db/workspace";

const HERE = dirname(fileURLToPath(import.meta.url));
/**
 * Where the seed remembers what it has already done.
 *
 * ONE FILE PER DATABASE, which is why this is overridable. The state file holds `requestId`s —
 * primary keys in a particular database — and every stage skips work it finds recorded there. Point
 * the seed at a second database while reading the first one's state and `STAGE=db` reports each
 * tender as already made, creates nothing, and leaves every later stage building on rows that are
 * not there. The failure is silent and the output looks like success, so the file is named after
 * the target rather than shared across them.
 */
const STATE_FILE = join(HERE, process.env.STATE_FILE ?? "seed-demo-state.json");

// ───────────────────────── identities ─────────────────────────

/** Clerk ids. The buyer organisation is the user's own; the two suppliers were created for this. */
const CLERK = {
  user: "user_3LvNnxsYc7zyl0II5bp5To8Lvqu",
  buyer: { id: "org_3LvNqwZHkyor2l5mUJsQnHWoVb0", name: "0xhaz's Org" },
  nordwind: { id: "org_3McMN5Z1Aizu8MIwXgeSLQ1xn64", name: "Nordwind Logistik AS" },
  baltic: { id: "org_3McMQgu24xt83W8K5VVMQ0rq14W", name: "Baltic Automation Oy" },
};

// ───────────────────────── chain ─────────────────────────

const CHAIN_ID = 5042002;
const REGISTRY = "0x24cedDfcBd0E63829a561fb5c701a9Dc4430FF6c";
const ATTESTATION_LOG = "0xBE3b811E8c812910E8bCC662Deff9C0CB829C24a";

/**
 * `rpc.testnet.arc.network` was NXDOMAIN while this was written and `rpc.testnet.arc.io` resolved,
 * so the working one goes first. Both stay in the list: Arc's endpoints share a rate limiter and a
 * single URL is a single point of failure.
 */
const RPCS = [
  // ARC_RPC_URL first when it is set, because `fallback` ranks by health over time and a write
  // that meets a dead endpoint on its first try still fails: two of these three were returning
  // nothing while a tender was being created, and the stage died with "fetch failed" twice
  // before anyone thought to curl them. Pinning the one that answers is the recovery.
  ...(process.env.ARC_RPC_URL ? [process.env.ARC_RPC_URL] : []),
  "https://rpc.testnet.arc.io",
  "https://rpc.testnet.arc.network",
  "https://rpc.blockdaemon.testnet.arc.network",
].filter((u, i, all) => all.indexOf(u) === i);

const arcTestnet = defineChain({
  id: CHAIN_ID,
  name: "Arc Testnet",
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: RPCS } },
});

const transport = fallback(RPCS.map((u) => http(u, { timeout: 30_000 })));
const publicClient = createPublicClient({ chain: arcTestnet, transport });

/** USDC's approve, the only ERC-20 call this fixture makes. Declared once. */
const ERC20_APPROVE_ABI = [
  {
    type: "function",
    name: "approve",
    inputs: [
      { name: "spender", type: "address" },
      { name: "value", type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
    stateMutability: "nonpayable",
  },
];

/** AWARD_RECOMMENDATION as a right-padded bytes32, the way a Solidity string literal becomes one. */
const AWARD_RECOMMENDATION = toHex("AWARD_RECOMMENDATION", { size: 32 });

// ───────────────────────── money and shape ─────────────────────────

/**
 * Six-decimal USDC throughout. On Arc, USDC is both the gas token and the settlement asset, so
 * these are the same units the escrow moves and `parseEther` would be out by a factor of 10^12.
 *
 * The live policy (read from ProcurementPolicy on 2026-11-26) sets minBuyerStakeBps 500,
 * minDepositBps 500 and minRevealedBids 2, so the stake is 5%, the deposit comfortably exceeds 5%
 * of the lowest bid, and any tender meant to be awarded has at least two reveals.
 */
const BUDGET = 500_000n; // 0.50 USDC
const DEPOSIT = 50_000n; // 0.05 USDC
const STAKE_BPS = 500;
const DELIVERY_WINDOW = 7 * 24 * 60 * 60; // 7 days; `_validate` floors this at 5 minutes
const ACCEPTANCE_WINDOW = 24 * 60 * 60; // 1 day; floored at 1 minute
const RUBRIC_HASH = hashScoringRubric();

/**
 * The two functions `QualifiedRFQRegistryV2` adds, which the shared `RFQRegistryAbi` does not
 * carry — it is generated from V1. Declared here rather than regenerating the shared ABI, because
 * a fixture is the wrong reason to change an artefact the application reads.
 */
const QUALIFIED_V2_ABI = parseAbi([
  "function requireConcordium(uint256 rfqId)",
  "function requiresConcordium(uint256) view returns (bool)",
  "function qualifierV2() view returns (address)",
]);

/** Bid prices and delivery quotes per supplier. Nordwind is cheapest, so it wins where awarded. */
const BIDS = {
  s1: { price: 425_000n, delivery: Math.floor(DELIVERY_WINDOW * 0.6) },
  s2: { price: 450_000n, delivery: Math.floor(DELIVERY_WINDOW * 0.45) },
  s3: { price: 475_000n, delivery: Math.floor(DELIVERY_WINDOW * 0.3) },
};

const DAY = 24 * 60;

/**
 * The tenders, and the phase each is built to sit in.
 *
 * `bid`/`reveal`/`award` are minutes from the moment STAGE=create runs. `commits` and `reveals`
 * name supplier keys. A supplier in `commits` but not `reveals` forfeits its deposit, which is a
 * state worth being able to look at.
 */
const TENDERS = [
  {
    key: "bidding",
    type: "RFQ",
    title: "1,200 handheld barcode terminals, USB-C",
    description:
      "Replacement of the handheld terminal fleet across eleven distribution centres. Pricing per unit, delivered, including the charging cradles and a three-year hardware warranty. An addendum has been issued since this pack was first published.",
    invited: true,
    bid: 3 * DAY,
    reveal: 3 * DAY + 60,
    award: 4 * DAY,
    commits: ["s3"],
    reveals: [],
    addendum: true,
    want: "Bidding — one sealed bid in, pack superseded by addendum 1",
  },
  {
    key: "selfbid",
    type: "RFQ",
    title: "Pallet racking inspection, 9 sites",
    description:
      "Annual statutory racking inspection across nine sites, to SEMA guidelines, with a written report and a risk-rated action list per site. Price for the full round.",
    invited: true,
    bid: 45,
    reveal: 4 * 60,
    award: 3 * DAY,
    commits: [],
    reveals: [],
    want: "Bidding — nothing committed, so you can seal and reveal your own bid",
  },
  {
    key: "reveal",
    type: "RFQ",
    title: "Cold-store refrigeration service contract",
    description:
      "Planned and reactive maintenance of six cold-store refrigeration plants, 24/7 callout, four-hour response. Price the annual contract.",
    invited: false,
    bid: 10,
    reveal: 3 * DAY,
    award: 4 * DAY,
    commits: ["s1", "s2"],
    reveals: [],
    want: "Reveal — bidding closed, two sealed bids waiting to be opened",
  },
  {
    key: "award",
    type: "RFQ",
    title: "Port crane predictive maintenance",
    description:
      "Vibration and thermal monitoring retrofit on fourteen ship-to-shore cranes, with a predictive maintenance dashboard and quarterly condition reporting.",
    invited: true,
    bid: 10,
    reveal: 18,
    award: 3 * DAY,
    commits: ["s1", "s2"],
    reveals: ["s1", "s2"],
    want: "Award — both bids revealed, decision outstanding",
  },
  {
    key: "awarded",
    type: "RFP",
    title: "Fleet telematics rollout, 340 vehicles",
    description:
      "Telematics hardware and platform for 340 vehicles, including installation scheduling, driver behaviour reporting and an API into our transport management system. A written proposal is required alongside the price.",
    invited: true,
    bid: 10,
    reveal: 18,
    award: 3 * DAY,
    commits: ["s1", "s2"],
    reveals: ["s1", "s2"],
    awardTo: "s1",
    want: "Awarded — attested and awarded to the cheapest revealed bid",
  },
  {
    key: "lifecycle",
    type: "RFQ",
    title: "Automated case-packing line, Klang DC",
    description:
      "Supply, installation and commissioning of a servo case-packing line at the Klang distribution centre, rated 40 cases a minute, including guarding to EN ISO 13857, operator training and twelve months of parts cover. Priced and paid against three milestones: delivery to site, mechanical installation, and commissioning sign-off.",
    invited: true,
    bid: 10,
    reveal: 18,
    award: 3 * DAY,
    commits: ["s1", "s2"],
    reveals: ["s1", "s2"],
    awardTo: "s1",
    // THREE MILESTONES AND A RETENTION, which is the whole reason this tender exists alongside
    // `awarded`. That one is a single 100% milestone with no retention, so its engagement opens
    // and closes in one acceptance and never shows a payment schedule at all. Real procurement
    // pays against progress and holds a little back until the end, and the contracts model both —
    // but only a tender that asked for them can demonstrate them.
    milestoneBps: [3000, 3000, 4000],
    // 5% withheld from each milestone and released when the engagement completes. The supplier's
    // credit therefore grows three times and then once more at the end, which is what makes
    // retention visible rather than merely configured.
    retentionBps: 500,
    deliver: true,
    want: "Completed — delivered and paid across three milestones, retention released",
  },
  {
    key: "qualified",
    type: "RFQ",
    title: "Controlled-substance cold chain, 14 depots",
    description:
      "Temperature-controlled transport and storage of scheduled pharmaceutical stock across fourteen depots, with continuous 2-8\u00b0C monitoring and chain-of-custody records per consignment. Bidders must be verified on Concordium before a bid is accepted: the contract refuses a commit from an address holding no current qualification for this tender, and refuses the award if that qualification has lapsed by then.",
    // Public, so the notice can be read with no account — which is the point of a tender whose
    // gate is identity rather than invitation. Anyone may come and prove; not everyone may bid.
    invited: false,
    bid: 3 * DAY,
    reveal: 3 * DAY + 60,
    award: 4 * DAY,
    // NOTHING IS SEEDED INTO IT, and that is not an omission. A qualification needs a
    // zero-knowledge presentation from a real Concordium wallet, which no script can produce —
    // `recordQualification` verifies a quorum-signed finalization certificate on chain rather
    // than taking the qualifier's word. So the seeded suppliers cannot bid here, which is the
    // gate working.
    commits: [],
    reveals: [],
    concordium: true,
    want: "Bidding — Concordium required, so an unqualified commit is refused on chain",
  },
  {
    key: "noaward",
    type: "RFQ",
    title: "Site security monitoring, 18 depots",
    description:
      "Monitored intruder and perimeter alarm cover for eighteen depots, with keyholding and an agreed escalation list per site.",
    invited: false,
    bid: 10,
    reveal: 18,
    award: 26,
    commits: ["s1", "s2", "s3"],
    reveals: ["s1"],
    want: "NoAward — expired with one reveal, so no award was possible and two deposits forfeit",
  },
  {
    key: "cancelled",
    type: "RFQ",
    title: "Spare parts consignment hub",
    description:
      "Consignment stock hub for fast-moving spare parts, held on our site at the supplier's risk, replenished against consumption data.",
    invited: true,
    bid: 3 * DAY,
    reveal: 3 * DAY + 60,
    award: 4 * DAY,
    commits: [],
    reveals: [],
    cancel: true,
    want: "Cancelled — withdrawn by the buyer before any bid was placed",
  },
];

/** Requests that never go on chain, so the workspace shows the statuses that are not phases. */
const OFF_CHAIN = [
  {
    key: "sounding",
    type: "RFI",
    title: "Annual workwear supply — market sounding",
    description:
      "We are testing the market before writing a specification. Tell us what is available, what lead times look like and where our current approach is costing us money. This binds nobody and takes no deposit.",
    invited: false,
    status: "open",
    pack: true,
    want: "RFI taking responses — no deposit, nothing on chain",
  },
  {
    key: "draft",
    type: "RFQ",
    title: "Depot lighting retrofit, phase 2",
    description:
      "LED retrofit of the remaining four depots, following phase 1. Scope is still being written; this is not open to suppliers yet.",
    invited: true,
    status: "draft",
    pack: false,
    want: "Draft — not yet open, no pack published",
  },
];

// ───────────────────────── pack documents ─────────────────────────

/** Small but real files, so the pack hash covers something and a download returns bytes. */
const docsFor = (t) => {
  const body = (title, lines) =>
    Buffer.from(
      `${title}\n${"=".repeat(title.length)}\n\nTender: ${t.title}\n\n${lines.join("\n")}\n`,
      "utf8",
    );
  const files = [
    {
      kind: "reference",
      filename: "specification.pdf",
      bytes: body("Specification", [
        t.description,
        "",
        "1. Scope of supply",
        "2. Technical requirements",
        "3. Delivery and acceptance",
        "4. Warranty and support",
      ]),
    },
    {
      kind: "reference",
      filename: "terms-and-conditions.pdf",
      bytes: body("Conditions of contract", [
        "Payment: on acceptance of each milestone, through the escrow recorded on chain.",
        "Retention: none.",
        "Liability: capped at the contract value.",
        "Governing law: as stated in the award letter.",
      ]),
    },
    {
      kind: "returnable",
      filename: "pricing-schedule.xlsx",
      bytes: body("Pricing schedule", [
        "Complete every line. The total is the price you commit to on chain.",
        "",
        "Line | Description | Qty | Unit price | Total",
      ]),
    },
  ];
  if (t.type === "RFP") {
    files.push({
      kind: "returnable",
      filename: "proposal-template.pdf",
      bytes: body("Proposal template", [
        "Answer each section in no more than two pages.",
        "",
        "A. Approach and method",
        "B. Programme and resourcing",
        "C. Risk and mitigation",
        "D. References",
      ]),
    });
  }
  return files;
};

// ───────────────────────── helpers ─────────────────────────

const log = (...a) => console.log(...a);
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** Six decimals, because on Arc USDC is both the gas token and the money. */
const usdc = (v) => `${formatUnits(v ?? 0n, 6)} USDC`;

const loadState = () =>
  existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
const saveState = (s) => writeFileSync(STATE_FILE, `${JSON.stringify(s, null, 2)}\n`);

/** The private keys live in .env.testnet, which is gitignored; they are testnet-only by policy. */
function readTestnetEnv() {
  const path = join(HERE, "../../../.env.testnet");
  const out = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^([A-Z_0-9]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

/**
 * KEYS=reveal,award limits a stage to those tenders.
 *
 * The short-window tenders have minutes to live, so being able to create and commit those first —
 * and leave the three-day ones for afterwards — is the difference between a seeded phase and a
 * lapsed deadline.
 */
const ONLY = process.env.KEYS ? new Set(process.env.KEYS.split(",").map((s) => s.trim())) : null;
const wanted = (key) => ONLY === null || ONLY.has(key);

const PHASES = ["None", "Bidding", "Reveal", "Award", "Awarded", "NoAward", "Cancelled"];

async function phaseOf(rfqId) {
  const p = await publicClient.readContract({
    address: REGISTRY,
    abi: RFQRegistryAbi,
    functionName: "phase",
    args: [BigInt(rfqId)],
  });
  return PHASES[Number(p)] ?? "None";
}

async function chainNow() {
  const b = await publicClient.getBlock();
  return Number(b.timestamp);
}

async function send(wallet, params, what) {
  const hash = await wallet.writeContract(params);
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== "success") throw new Error(`${what} reverted (${hash})`);
  log(`    ${what} ✓ ${hash}`);
  return hash;
}

/**
 * The salt for a seeded bid, derived so a later stage can recompute it.
 *
 * Deterministic on purpose, and that is exactly why a real bid must never work this way: the salt
 * is what makes a sealed bid sealed, and the application derives it in the browser and keeps it
 * there. These bids are a fixture whose reveals have to survive the script being re-run.
 */
const saltFor = (rfqId, who) =>
  `0x${sha256(Buffer.from(`sealedrfq.demo.salt|${rfqId}|${who}`, "utf8"))}`;

const proposalFor = (rfqId, who) =>
  `0x${sha256(Buffer.from(`sealedrfq.demo.proposal|${rfqId}|${who}`, "utf8"))}`;

// ───────────────────────── STAGE=db ─────────────────────────

async function stageDb() {
  log("\n── resolving identities");
  const userId = await upsertUser(CLERK.user);
  const buyer = await upsertOrganization(CLERK.buyer.id, CLERK.buyer.name);
  const nordwind = await upsertOrganization(CLERK.nordwind.id, CLERK.nordwind.name);
  const baltic = await upsertOrganization(CLERK.baltic.id, CLERK.baltic.name);
  log(`   user     ${userId}`);
  log(`   buyer    ${buyer}  ${CLERK.buyer.name}`);
  log(`   supplier ${nordwind}  ${CLERK.nordwind.name}`);
  log(`   supplier ${baltic}  ${CLERK.baltic.name}`);

  /*
   * THE MEMBERSHIPS, WITHOUT WHICH NONE OF THE ABOVE IS REACHABLE. `requireOrg` resolves the
   * workspace from the session's organisation, and row-level security keys every procurement table
   * to a membership row. Seed a database that has none and the tenders exist, the policies hide
   * them from everybody, and `/app` sends the only person who should see them back to choose an
   * organisation they are not in.
   *
   * Clerk's webhook is what normally writes these, and on a fresh deployment it cannot: Clerk
   * delivers events, it does not backfill them, so a membership created months before the endpoint
   * existed is never sent. The row has to be made here or the seed is unusable remotely.
   *
   * `sync_membership` is the same function the webhook calls, so this is the real door and not an
   * INSERT around it — including its idempotence, which is what lets this stage be re-run.
   */
  for (const [label, org, role] of [
    ["buyer", CLERK.buyer, "org:admin"],
    ["nordwind", CLERK.nordwind, "org:admin"],
    ["baltic", CLERK.baltic, "org:admin"],
  ]) {
    await upsertMembership({
      clerkUserId: CLERK.user,
      clerkOrgId: org.id,
      role,
      // Dated now rather than epoch: `sync_membership` orders by this, and a zero timestamp loses
      // to every later event, including a removal that has already been processed.
      at: new Date(),
    });
    log(`   member   ${CLERK.user} -> ${label} as ${role}`);
  }

  const state = loadState();
  state.ids = { userId, buyer, nordwind, baltic };
  state.requests ??= {};

  // Give the supplier organisations a profile, so the directory has something to list. Through
  // `updateCompanyProfile` and not an UPDATE: `organizations` is granted column by column to
  // `sealedrfq_app`, and this function is the door that grant was written for.
  const PROFILES = [
    [
      nordwind,
      {
        country: "NO",
        summary:
          "Third-party logistics and warehouse automation across the Nordics. 240 staff, four distribution centres.",
        website: "https://nordwind-logistik.example.com",
        contact_email: "tenders@nordwind-logistik.example.com",
        capabilities: ["warehouse-automation", "cold-chain", "fleet-telematics"],
        regions: ["NO", "SE", "DK"],
      },
    ],
    [
      baltic,
      {
        country: "FI",
        summary:
          "Industrial automation integrator: refrigeration controls, crane instrumentation and telematics. Founded 2009.",
        website: "https://baltic-automation.example.com",
        contact_email: "bids@baltic-automation.example.com",
        capabilities: ["industrial-automation", "refrigeration", "crane-instrumentation"],
        regions: ["FI", "EE", "SE"],
      },
    ],
  ];
  for (const [org, p] of PROFILES) {
    await updateCompanyProfile(userId, org, {
      summary: p.summary,
      website: p.website,
      contact_email: p.contact_email,
      contact_visibility: "public",
      discoverable: true,
      country: p.country,
      can_buy: false,
      can_supply: true,
    });
    for (const tag of p.capabilities) await setListing(userId, org, "capability", tag, true);
    for (const region of p.regions) await setListing(userId, org, "region", region, true);
  }
  log("   supplier profiles set, both discoverable in the directory");

  const suppliers = [nordwind, baltic];

  for (const t of [...TENDERS, ...OFF_CHAIN]) {
    if (state.requests[t.key]) {
      log(`\n── ${t.key}: already seeded (${state.requests[t.key].requestId}), skipping`);
      continue;
    }
    log(`\n── ${t.key}: ${t.title}`);

    const req = await createRequest(userId, {
      orgId: buyer,
      type: t.type,
      title: t.title,
      description: t.description,
      inviteOnly: t.invited,
    });
    log(`   request ${req.id}  (${t.type}, ${t.invited ? "invited only" : "public"})`);

    const record = { requestId: req.id, want: t.want };

    // Invitations first: a supplier must be invited before it can acknowledge or ask anything.
    for (const s of suppliers) await invite(userId, buyer, req.id, s);
    log("   invited both supplier organisations");

    if (t.pack !== false) {
      for (const d of docsFor(t)) {
        await addPackDocument(userId, buyer, { ...d, requestId: req.id });
      }
      // The closing date the pack commits to IS the on-chain bid deadline. publishParams reads
      // `pack.deadlineAt` for `bidDeadline` precisely so the two cannot drift.
      const minutes = t.bid ?? 7 * DAY;
      const deadlineAt = new Date(Date.now() + minutes * 60_000);
      const { manifestRoot } = await publishPack(userId, buyer, {
        requestId: req.id,
        deadlineAt,
        rubricHash: RUBRIC_HASH,
      });
      record.manifestRoot = manifestRoot;
      record.deadlineAt = Math.floor(deadlineAt.getTime() / 1000);
      log(`   pack v1 published, root ${manifestRoot}`);
      log(`   closes ${deadlineAt.toISOString()} (${minutes} min from now)`);
    }

    if (t.status && t.status !== "draft") {
      await setStatus(userId, buyer, req.id, t.status);
      log(`   status → ${t.status}`);
    } else if (!t.status) {
      await setStatus(userId, buyer, req.id, "open");
      log("   status → open");
    }

    state.requests[t.key] = record;
    saveState(state);
  }

  // ── participation, acknowledgement, clarifications, addenda ──
  log("\n── supplier participation");
  for (const t of [...TENDERS, ...OFF_CHAIN]) {
    const r = state.requests[t.key];
    if (!r || t.pack === false) continue;
    for (const [name, org] of [
      ["Nordwind", nordwind],
      ["Baltic", baltic],
    ]) {
      // Two separate acts, so one failing does not hide the other. `registerInterest` is
      // SELF-registration and 0029 only opens it on a public tender; on an invite-only one the
      // buyer's `invite` above already made this organisation a participant, so the refusal here
      // is correct and the acknowledgement must still happen.
      let how = "invited";
      try {
        await registerInterest(userId, org, r.requestId);
        how = "self-registered";
      } catch {
        /* invite-only, or already a participant */
      }
      try {
        await acknowledgePack(userId, org, { requestId: r.requestId, ordinal: 1 });
        log(`   ${t.key}: ${name} ${how}, acknowledged pack v1`);
      } catch (e) {
        log(`   ${t.key}: ${name} could not acknowledge — ${e.message}`);
      }
    }
  }

  log("\n── clarification register");
  const QUESTIONS = {
    bidding: [
      [
        "nordwind",
        "Is the charging cradle count per terminal or per shift, and are spares included in the warranty?",
        "One cradle per terminal, plus five per site as spares. Spares are covered by the same three-year warranty.",
      ],
      [
        "baltic",
        "Will you accept a terminal with a 2D imager rather than a laser scanner?",
        "Yes, provided it reads the GS1-128 labels in the specification at the stated range. Addendum 1 records this.",
      ],
    ],
    award: [
      [
        "baltic",
        "Are crane downtime windows for the retrofit fixed, or can they be agreed per berth?",
        "Agreed per berth with the terminal operator, with four weeks' notice. No berth may be out of service for more than 36 hours.",
      ],
    ],
    awarded: [
      [
        "nordwind",
        "Does the API into the transport management system have to be built by the supplier, or will you provide an endpoint?",
        "We provide the endpoint and its documentation. The supplier builds and maintains the integration to it.",
      ],
    ],
    reveal: [
      [
        "nordwind",
        "Is the four-hour response time measured to attendance on site or to first contact?",
        "To attendance on site, measured from the alarm being raised.",
      ],
    ],
  };
  const orgOf = { nordwind, baltic };
  for (const [key, list] of Object.entries(QUESTIONS)) {
    const r = state.requests[key];
    if (!r) continue;
    // Guarded, because a second run would ask the same question again and the register is a record
    // of what was asked, not a set.
    if (r.clarificationsAsked) {
      log(`   ${key}: register already seeded`);
      continue;
    }
    for (const [who, question, answer] of list) {
      try {
        const { id } = await askClarification(userId, orgOf[who], {
          requestId: r.requestId,
          question,
        });
        await answerClarification(userId, buyer, { id, answer });
        log(`   ${key}: asked by ${who}, answered`);
      } catch (e) {
        log(`   ${key}: clarification — ${e.message}`);
      }
    }
    const { published } = await publishClarifications(userId, buyer, r.requestId);
    r.clarificationsAsked = true;
    saveState(state);
    log(`   ${key}: ${published} answer(s) disclosed to every participant`);
  }

  log("\n── addendum");
  for (const t of TENDERS.filter((x) => x.addendum)) {
    const r = state.requests[t.key];
    if (!r || r.addendumIssued) continue;
    // `material` is the only tier that mints a version: a `clarification` restates what the pack
    // already says and so invalidates nobody's acknowledgement, and a `fundamental` change would
    // have drawn a different field of bidders and is therefore a new tender. The deadline is left
    // alone on purpose, so the on-chain `bidDeadline` still matches the date the pack commits to.
    const res = await issueAddendum(userId, buyer, {
      requestId: r.requestId,
      tier: "material",
      summary:
        "Addendum 1. A 2D imager is acceptable in place of a laser scanner where it reads GS1-128 at the specified range. Spare cradles are confirmed as five per site, under the same three-year warranty. The closing date is unchanged.",
      documents: [
        {
          kind: "reference",
          filename: "addendum-1.pdf",
          bytes: Buffer.from(
            "Addendum 1\n==========\n\n2D imagers accepted where they read GS1-128 at the specified range.\nSpare cradles: five per site, same three-year warranty.\nClosing date unchanged.\n",
            "utf8",
          ),
        },
      ],
    });
    r.addendumIssued = res;
    r.packV2Root = res.manifestRoot;
    saveState(state);
    log(
      `   ${t.key}: addendum ${res.number} issued, pack v${res.ordinal}, root ${res.manifestRoot}`,
    );
    log("   (the on-chain tender still commits to v1, which is the superseded-pack warning)");
  }

  /*
   * THE READ HAS TO BE INSIDE A TENANT, and this is where it silently was not.
   *
   * `pool.query` opens a transaction with no `app.user_id` or `app.org_id` set, and every policy
   * on `pack_documents` consults them — so the SELECT returned nothing, the two loops below never
   * ran, `recordDownload` was never called, and the summary line underneath announced a download
   * log that did not exist. Nothing threw, because there was nothing to throw: zero rows is a
   * perfectly good answer to a query nobody is entitled to see the rows of. The symptom was an
   * empty "who has taken the pack" panel on a seeded workspace, and the fixture insisting it had
   * filled one.
   *
   * The buyer is the right tenant to read as: they own the request, and the buyer's own view is
   * the one the panel renders.
   */
  log("\n── download log");
  let logged = 0;
  for (const t of [...TENDERS, ...OFF_CHAIN]) {
    const r = state.requests[t.key];
    if (!r || t.pack === false) continue;
    const rows = await withTenant(userId, buyer, async (q) => {
      const res = await q.query(
        "SELECT id FROM pack_documents WHERE request_id = $1 ORDER BY created_at LIMIT 2",
        [r.requestId],
      );
      return res.rows;
    });
    if (rows.length === 0) log(`   ${t.key}: no pack documents visible to the buyer`);
    for (const row of rows) {
      for (const org of suppliers) {
        try {
          await recordDownload({
            requestId: r.requestId,
            packDocumentId: row.id,
            orgId: org,
          });
          logged += 1;
        } catch (e) {
          log(`   ${t.key}: download — ${e.message}`);
        }
      }
    }
  }
  // The count, so a run that recorded nothing cannot read as a run that recorded everything.
  log(`   ${logged} download(s) recorded across every published pack`);

  saveState(state);
  log("\n── database stage complete");
}

// ───────────────────────── STAGE=wallets ─────────────────────────

/**
 * Link the two supplier wallets to the user without a signature.
 *
 * THIS IS THE ONE PLACE THE FIXTURE CHEATS, and it is worth being explicit about. The real flow
 * issues a challenge, the wallet signs it, and `linkWallet` spends the challenge against the
 * recovered address. Here the challenge is issued and spent in the same breath, so nothing proves
 * the user holds those keys. It is done this way because the alternative is a browser signature
 * per wallet, which a script cannot produce. Revoke these links before trusting anything about
 * wallet custody.
 */
async function stageWallets() {
  const env = readTestnetEnv();
  const state = loadState();
  const userId = state.ids?.userId ?? (await upsertUser(CLERK.user));

  for (const [name, addr] of [
    ["Nordwind", env.SUPPLIER_1_ADDRESS],
    ["Baltic", env.SUPPLIER_2_ADDRESS],
  ]) {
    const address = addr.toLowerCase();
    const live = await pool.query(
      `SELECT id FROM wallet_links
        WHERE chain_namespace = 'eip155' AND chain_id = $1
          AND lower(address) = $2 AND revoked_at IS NULL`,
      [CHAIN_ID, address],
    );
    if (live.rowCount > 0) {
      log(`   ${name}: ${address} already linked`);
      continue;
    }
    // Inside `withUser`: `app.issue_wallet_challenge` is SECURITY DEFINER and refuses without an
    // acting user, because a challenge belongs to the person who will spend it.
    const nonce = await withUser(userId, async (q) => {
      const { rows } = await q.query("SELECT nonce FROM app.issue_wallet_challenge($1, $2)", [
        address,
        "10 minutes",
      ]);
      return rows[0].nonce;
    });
    const { linkWallet } = await import("@sealedrfq/db/identity");
    const id = await linkWallet({
      userId,
      chainNamespace: "eip155",
      chainId: CHAIN_ID,
      address,
      challengeId: nonce,
      accountType: "eoa",
    });
    log(`   ${name}: linked ${address} (wallet_links ${id})`);
  }
}

// ───────────────────────── STAGE=extend ─────────────────────────

/**
 * Push a lapsed closing date forward, so a tender can still be created on chain.
 *
 * The short-window tenders exist to sit in Reveal, Award and NoAward, and their closing dates are
 * minutes wide. Publishing the pack and creating the tender are two stages, so a slow database
 * stage can spend the whole window before the chain ever sees it.
 *
 * The instrument is the product's own: a material addendum carrying a later deadline.
 * `checkDeadlineMove` allows only later, and `issueAddendum` refuses the move outright once the
 * tender is on chain (`ON_CHAIN_DEADLINE_FIXED`) — which is why this runs BEFORE STAGE=create and
 * cannot be used to rescue anything afterwards. A tender already on chain keeps the date it
 * committed to, as it should.
 */
async function stageExtend() {
  const state = loadState();
  if (!state.requests) throw new Error("run STAGE=db first");
  const { userId, buyer } = state.ids;

  // Enough slack for STAGE=create and STAGE=commit to finish inside the bidding window.
  const SLACK_MIN = 6;

  for (const t of [...TENDERS, ...OFF_CHAIN]) {
    const r = state.requests[t.key];
    if (!r || t.pack === false || !r.deadlineAt) continue;
    if (r.rfqId) {
      log(`   ${t.key}: already on chain, its deadline is fixed`);
      continue;
    }
    const minutesLeft = (r.deadlineAt * 1000 - Date.now()) / 60_000;
    if (minutesLeft > SLACK_MIN) {
      log(`   ${t.key}: closes in ${minutesLeft.toFixed(1)} min, no extension needed`);
      continue;
    }

    const minutes = t.bid ?? 7 * DAY;
    const deadlineAt = new Date(Date.now() + minutes * 60_000);
    const res = await issueAddendum(userId, buyer, {
      requestId: r.requestId,
      tier: "material",
      summary: `Addendum: the closing date is extended to ${deadlineAt.toISOString()}. Nothing else in the pack changes. Suppliers who already acknowledged an earlier version should acknowledge this one.`,
      deadlineAt,
    });
    r.manifestRoot = res.manifestRoot;
    r.deadlineAt = Math.floor(deadlineAt.getTime() / 1000);
    r.extendedTo = res.ordinal;
    saveState(state);
    log(
      `   ${t.key}: extended to ${deadlineAt.toISOString()} (${minutes} min), pack v${res.ordinal}, root ${res.manifestRoot}`,
    );

    // The suppliers acknowledge the version that is now current, so the bid page does not refuse
    // them for an acknowledgement older than the pack.
    for (const [name, org] of [
      ["Nordwind", state.ids.nordwind],
      ["Baltic", state.ids.baltic],
    ]) {
      try {
        await acknowledgePack(userId, org, { requestId: r.requestId, ordinal: res.ordinal });
        log(`   ${t.key}: ${name} acknowledged pack v${res.ordinal}`);
      } catch (e) {
        log(`   ${t.key}: ${name} — ${e.message}`);
      }
    }
  }
  log("\n── extend stage complete");
}

// ───────────────────────── STAGE=create ─────────────────────────

async function stageCreate() {
  const env = readTestnetEnv();
  const state = loadState();
  if (!state.requests) throw new Error("run STAGE=db first");

  const buyerAccount = privateKeyToAccount(env.BUYER_PK);
  const buyerWallet = createWalletClient({
    account: buyerAccount,
    chain: arcTestnet,
    transport,
  });
  const supplierAddr = {
    s1: env.SUPPLIER_1_ADDRESS,
    s2: env.SUPPLIER_2_ADDRESS,
    s3: env.SUPPLIER_3_ADDRESS,
  };

  log(`\n── creating tenders as buyer ${buyerAccount.address}`);
  const t0 = await chainNow();
  log(`   chain time ${t0}`);

  for (const t of TENDERS) {
    if (!wanted(t.key)) continue;
    const r = state.requests[t.key];
    if (!r) {
      log(`   ${t.key}: no request, run STAGE=db`);
      continue;
    }
    if (r.rfqId) {
      log(`   ${t.key}: already rfq ${r.rfqId} (${await phaseOf(r.rfqId)})`);
      continue;
    }

    // The pack's closing date is the bid deadline; the other two are offsets from the same base so
    // the ordering `_validate` demands cannot be broken by clock drift between stages.
    const bidDeadline = BigInt(r.deadlineAt);
    const base = Number(r.deadlineAt) - t.bid * 60;
    const revealDeadline = BigInt(base + t.reveal * 60);
    const awardDeadline = BigInt(base + t.award * 60);

    const invitees = t.invited ? [supplierAddr.s1, supplierAddr.s2, supplierAddr.s3] : [];

    const params = {
      rubricHash: RUBRIC_HASH,
      metadataHash: r.manifestRoot,
      category: toHex(t.type.toLowerCase(), { size: 32 }),
      region: toHex("global", { size: 32 }),
      budget: BUDGET,
      depositAmount: DEPOSIT,
      buyerStakeBps: STAKE_BPS,
      bidDeadline,
      revealDeadline,
      awardDeadline,
      // THE ENGAGEMENT'S SHAPE IS FIXED HERE AND NOWHERE ELSE. `award` hands these straight to
      // `adapter.startEngagement`, and the adapter stores them per rfq, so a tender that is to
      // show more than one milestone has to have said so before a single bid was placed. There is
      // no later call that adds one. Defaults keep every existing tender byte-identical.
      retentionBps: t.retentionBps ?? 0,
      deliveryWindow: t.deliveryWindow ?? DELIVERY_WINDOW,
      acceptanceWindow: t.acceptanceWindow ?? ACCEPTANCE_WINDOW,
      transitWindow: 0,
      bidMode: 0,
      milestoneBps: t.milestoneBps ?? [10_000],
      requiresProposal: t.type === "RFP",
      invitees,
      requiresQualification: false,
      metadataURI: "",
    };

    log(`\n   ${t.key}: ${t.title}`);
    const stake = (BUDGET * BigInt(STAKE_BPS)) / 10_000n;
    await send(
      buyerWallet,
      {
        address: env.USDC_ADDRESS,
        abi: ERC20_APPROVE_ABI,
        functionName: "approve",
        args: [REGISTRY, BUDGET + stake],
        chain: arcTestnet,
        account: buyerAccount,
      },
      "approve escrow",
    );

    const before = await publicClient.readContract({
      address: REGISTRY,
      abi: RFQRegistryAbi,
      functionName: "rfqCount",
    });
    const tx = await send(
      buyerWallet,
      {
        address: REGISTRY,
        abi: RFQRegistryAbi,
        functionName: "createRFQ",
        args: [params],
        chain: arcTestnet,
        account: buyerAccount,
      },
      "createRFQ",
    );
    const rfqId = Number(before) + 1;

    r.rfqId = rfqId;
    r.createTx = tx;
    saveState(state);
    log(`   ${t.key}: rfq ${rfqId}, phase ${await phaseOf(rfqId)} — want ${t.want}`);

    // Record the link through the application's own function, so the audit page can reach it.
    try {
      await recordChainTender(state.ids.userId, state.ids.buyer, {
        requestId: r.requestId,
        chainNamespace: "eip155",
        chainId: CHAIN_ID,
        registry: REGISTRY.toLowerCase(),
        rfqId: BigInt(rfqId),
        tenderId: null,
        txHash: tx.toLowerCase(),
      });
      log(`   ${t.key}: chain_tenders link recorded`);
    } catch (e) {
      log(`   ${t.key}: chain_tenders — ${e.message}`);
    }

    /*
     * ARM THE IDENTITY GATE, which is a separate call and deliberately so: `requireConcordium` is
     * the BUYER's, not the operator's. A tender that needs verified suppliers is a procurement
     * decision, and one deployment-wide switch would force it onto tenders that do not need it
     * and cannot have it.
     *
     * It fails closed. With the gate on and no qualifier configured the tender takes no bids at
     * all, rather than taking them unchecked — so this reads the registry's `qualifierV2` back
     * before arming anything, instead of creating a tender nobody can ever bid on.
     */
    if (t.concordium) {
      const qualifier = await publicClient.readContract({
        address: REGISTRY,
        abi: QUALIFIED_V2_ABI,
        functionName: "qualifierV2",
      });
      if (/^0x0{40}$/i.test(qualifier)) {
        log(`   ${t.key}: refusing to arm — the registry has no qualifier, so it would take no`);
        log("          bids at all. Set one with setQualifierV2 first.");
      } else {
        await send(
          buyerWallet,
          {
            address: REGISTRY,
            abi: QUALIFIED_V2_ABI,
            functionName: "requireConcordium",
            args: [BigInt(rfqId)],
            chain: arcTestnet,
            account: buyerAccount,
          },
          "buyer requires Concordium",
        );
        r.requiresConcordium = true;
        saveState(state);
        log(`   ${t.key}: identity gate armed against qualifier ${qualifier}`);
      }
    }
  }

  // Cancel the one meant to be Cancelled. Only lawful with no commits, which is why it has none.
  for (const t of TENDERS.filter((x) => x.cancel)) {
    const r = state.requests[t.key];
    if (!r?.rfqId || r.cancelled) continue;
    if ((await phaseOf(r.rfqId)) !== "Bidding") continue;
    log(`\n   ${t.key}: cancelling rfq ${r.rfqId}`);
    await send(
      buyerWallet,
      {
        address: REGISTRY,
        abi: RFQRegistryAbi,
        functionName: "cancelRFQ",
        args: [BigInt(r.rfqId)],
        chain: arcTestnet,
        account: buyerAccount,
      },
      "cancelRFQ",
    );
    r.cancelled = true;
    saveState(state);
    log(`   ${t.key}: phase ${await phaseOf(r.rfqId)}`);
  }

  saveState(state);
  log("\n── create stage complete");
}

// ───────────────────────── STAGE=commit ─────────────────────────

async function stageCommit() {
  const env = readTestnetEnv();
  const state = loadState();
  const pk = { s1: env.SUPPLIER_1_PK, s2: env.SUPPLIER_2_PK, s3: env.SUPPLIER_3_PK };

  for (const t of TENDERS) {
    if (!wanted(t.key)) continue;
    const r = state.requests?.[t.key];
    if (!r?.rfqId || t.commits.length === 0) continue;
    const phase = await phaseOf(r.rfqId);
    if (phase !== "Bidding") {
      log(`   ${t.key}: phase ${phase}, bidding is over — nothing to commit`);
      continue;
    }
    log(`\n   ${t.key}: rfq ${r.rfqId}`);
    for (const who of t.commits) {
      const account = privateKeyToAccount(pk[who]);
      const existing = await publicClient.readContract({
        address: REGISTRY,
        abi: RFQRegistryAbi,
        functionName: "getBid",
        args: [BigInt(r.rfqId), account.address],
      });
      if (existing.commitHash !== `0x${"00".repeat(32)}`) {
        log(`    ${who} already committed`);
        continue;
      }
      const wallet = createWalletClient({ account, chain: arcTestnet, transport });
      const bid = BIDS[who];
      const proposal = t.type === "RFP" ? proposalFor(r.rfqId, who) : `0x${"00".repeat(32)}`;
      const commitHash = await publicClient.readContract({
        address: REGISTRY,
        abi: RFQRegistryAbi,
        functionName: "computeCommitment",
        args: [
          BigInt(r.rfqId),
          account.address,
          bid.price,
          bid.delivery,
          proposal,
          saltFor(r.rfqId, who),
        ],
      });
      await send(
        wallet,
        {
          address: env.USDC_ADDRESS,
          abi: ERC20_APPROVE_ABI,
          functionName: "approve",
          args: [REGISTRY, DEPOSIT],
          chain: arcTestnet,
          account,
        },
        `${who} approve deposit`,
      );
      await send(
        wallet,
        {
          address: REGISTRY,
          abi: RFQRegistryAbi,
          functionName: "commitBid",
          args: [BigInt(r.rfqId), commitHash],
          chain: arcTestnet,
          account,
        },
        `${who} commitBid`,
      );
    }
  }
  log("\n── commit stage complete");
}

// ───────────────────────── STAGE=reveal ─────────────────────────

async function stageReveal() {
  const env = readTestnetEnv();
  const state = loadState();
  const pk = { s1: env.SUPPLIER_1_PK, s2: env.SUPPLIER_2_PK, s3: env.SUPPLIER_3_PK };

  for (const t of TENDERS) {
    if (!wanted(t.key)) continue;
    const r = state.requests?.[t.key];
    if (!r?.rfqId || t.reveals.length === 0) continue;
    const phase = await phaseOf(r.rfqId);
    if (phase !== "Reveal") {
      log(`   ${t.key}: phase ${phase}, not revealing`);
      continue;
    }
    log(`\n   ${t.key}: rfq ${r.rfqId}`);
    for (const who of t.reveals) {
      const account = privateKeyToAccount(pk[who]);
      const bid = await publicClient.readContract({
        address: REGISTRY,
        abi: RFQRegistryAbi,
        functionName: "getBid",
        args: [BigInt(r.rfqId), account.address],
      });
      if (bid.revealed) {
        log(`    ${who} already revealed`);
        continue;
      }
      const wallet = createWalletClient({ account, chain: arcTestnet, transport });
      const b = BIDS[who];
      const proposal = t.type === "RFP" ? proposalFor(r.rfqId, who) : `0x${"00".repeat(32)}`;
      await send(
        wallet,
        {
          address: REGISTRY,
          abi: RFQRegistryAbi,
          functionName: "revealBid",
          args: [BigInt(r.rfqId), b.price, b.delivery, proposal, saltFor(r.rfqId, who)],
          chain: arcTestnet,
          account,
        },
        `${who} revealBid ${Number(b.price) / 1e6} USDC`,
      );
    }
  }
  log("\n── reveal stage complete");
}

// ───────────────────────── STAGE=award ─────────────────────────

async function stageAward() {
  const env = readTestnetEnv();
  const state = loadState();
  const pk = { s1: env.SUPPLIER_1_PK, s2: env.SUPPLIER_2_PK, s3: env.SUPPLIER_3_PK };

  const evaluator = privateKeyToAccount(env.EVALUATOR_PK);
  const awarder = privateKeyToAccount(env.AWARDER_PK);
  const evalWallet = createWalletClient({ account: evaluator, chain: arcTestnet, transport });
  const awardWallet = createWalletClient({ account: awarder, chain: arcTestnet, transport });

  for (const t of TENDERS.filter((x) => x.awardTo)) {
    const r = state.requests?.[t.key];
    if (!r?.rfqId) continue;
    const phase = await phaseOf(r.rfqId);
    if (phase === "Awarded") {
      log(`   ${t.key}: already Awarded`);
      continue;
    }
    if (phase !== "Award") {
      log(`   ${t.key}: phase ${phase}, cannot award yet`);
      continue;
    }

    const winner = privateKeyToAccount(pk[t.awardTo]).address;
    log(`\n   ${t.key}: rfq ${r.rfqId}, awarding to ${winner}`);

    // The registry will not award without an EVALUATOR attestation of this exact evaluation hash.
    const evaluationHash = `0x${sha256(
      Buffer.from(
        JSON.stringify({
          schema: "sealedrfq.demo.evaluation.v1",
          rfqId: r.rfqId,
          winner,
          rubric: RUBRIC_HASH,
        }),
        "utf8",
      ),
    )}`;
    const subject = await publicClient.readContract({
      address: REGISTRY,
      abi: RFQRegistryAbi,
      functionName: "awardSubject",
      args: [BigInt(r.rfqId), winner],
    });
    const attested = await publicClient.readContract({
      address: ATTESTATION_LOG,
      abi: AttestationLogAbi,
      functionName: "isAttested",
      args: [subject, evaluationHash, AWARD_RECOMMENDATION],
    });
    if (!attested) {
      await send(
        evalWallet,
        {
          address: ATTESTATION_LOG,
          abi: AttestationLogAbi,
          functionName: "attest",
          args: [AWARD_RECOMMENDATION, subject, evaluationHash, toHex("rubric", { size: 32 })],
          chain: arcTestnet,
          account: evaluator,
        },
        "evaluator attest AWARD_RECOMMENDATION",
      );
    } else {
      log("    attestation already present");
    }

    await send(
      awardWallet,
      {
        address: REGISTRY,
        abi: RFQRegistryAbi,
        functionName: "award",
        args: [BigInt(r.rfqId), winner, evaluationHash, RUBRIC_HASH],
        chain: arcTestnet,
        account: awarder,
      },
      "awarder award",
    );
    r.awardedTo = winner;
    r.evaluationHash = evaluationHash;
    saveState(state);
    log(`   ${t.key}: phase ${await phaseOf(r.rfqId)}`);
  }
  log("\n── award stage complete");
}

// ───────────────────────── STAGE=settle ─────────────────────────

const DEPOSIT_STATES = ["None", "Held", "Refunded", "RolledOver", "Forfeited"];

/**
 * Close the expired tender and settle every deposit, so the money has somewhere to have gone.
 *
 * TWO THINGS THAT LOOK LIKE ONE. `phase()` is derived from `block.timestamp`, but `status` is
 * stored — so a tender past its award deadline REPORTS NoAward while its status is still Open, and
 * `settleDeposit` refuses it (`WrongPhase`) because it checks the status. `closeNoAward` is what
 * moves the stored status, and it is permissionless once the tender is expired or unawardable.
 * Until it is called, nobody's deposit can move and the escrow sits with the registry.
 *
 * The three outcomes `BidDeposit` documents all become visible here:
 *   revealed but not awarded -> Refunded to the bidder
 *   never revealed           -> Forfeited to the buyer
 *   the winner               -> RolledOver into the performance stake, already done at award
 */
async function stageSettle() {
  const env = readTestnetEnv();
  const state = loadState();
  const addrs = {
    s1: env.SUPPLIER_1_ADDRESS,
    s2: env.SUPPLIER_2_ADDRESS,
    s3: env.SUPPLIER_3_ADDRESS,
  };
  // Permissionless calls, so any funded key will do; the buyer's is already to hand.
  const account = privateKeyToAccount(env.BUYER_PK);
  const wallet = createWalletClient({ account, chain: arcTestnet, transport });

  for (const t of TENDERS) {
    const r = state.requests?.[t.key];
    if (!r?.rfqId || t.commits.length === 0) continue;
    const phase = await phaseOf(r.rfqId);
    if (phase !== "Awarded" && phase !== "NoAward") {
      log(`   ${t.key}: phase ${phase}, nothing to settle yet`);
      continue;
    }

    const rfq = await publicClient.readContract({
      address: REGISTRY,
      abi: RFQRegistryAbi,
      functionName: "getRFQ",
      args: [BigInt(r.rfqId)],
    });
    // status 1 == Open. The phase says NoAward, the status has not caught up, and settleDeposit
    // reads the status.
    if (Number(rfq.status) === 1) {
      log(`\n   ${t.key}: rfq ${r.rfqId} reports ${phase} but is still Open — closing it`);
      await send(
        wallet,
        {
          address: REGISTRY,
          abi: RFQRegistryAbi,
          functionName: "closeNoAward",
          args: [BigInt(r.rfqId)],
          chain: arcTestnet,
          account,
        },
        "closeNoAward",
      );
    }

    for (const who of t.commits) {
      const bid = await publicClient.readContract({
        address: REGISTRY,
        abi: RFQRegistryAbi,
        functionName: "getBid",
        args: [BigInt(r.rfqId), addrs[who]],
      });
      const held = Number(bid.deposit) === 1;
      if (!held) {
        log(`   ${t.key}: ${who} deposit already ${DEPOSIT_STATES[Number(bid.deposit)]}`);
        continue;
      }
      await send(
        wallet,
        {
          address: REGISTRY,
          abi: RFQRegistryAbi,
          functionName: "settleDeposit",
          args: [BigInt(r.rfqId), addrs[who]],
          chain: arcTestnet,
          account,
        },
        `settle ${who} (revealed=${bid.revealed})`,
      );
      const after = await publicClient.readContract({
        address: REGISTRY,
        abi: RFQRegistryAbi,
        functionName: "getBid",
        args: [BigInt(r.rfqId), addrs[who]],
      });
      log(`   ${t.key}: ${who} deposit → ${DEPOSIT_STATES[Number(after.deposit)]}`);
    }
  }
  log("\n── settle stage complete");
}

// ───────────────────────── STAGE=selfbid ─────────────────────────

/**
 * Mint a fresh tender with nothing committed, so you can seal your own bid and then reveal it.
 *
 * A stage rather than a fixed entry in `TENDERS`, because this is the one tender whose window has
 * to start when a PERSON sits down. The original `selfbid` entry proved it: its window was set
 * during STAGE=db, the extend stage judged the time left sufficient, and it had lapsed into Reveal
 * before anyone opened a browser. A tender on chain keeps the date it committed to, so there is no
 * repairing that one — only minting another.
 *
 * MINUTES=40 by default. Long enough to find the page and seal a bid, short enough that the reveal
 * is the same sitting. `MINUTES=2880` instead gives a tender that stays open for two days, for
 * sealing now and revealing another time.
 */
async function stageSelfbid() {
  const env = readTestnetEnv();
  const state = loadState();
  if (!state.ids) throw new Error("run STAGE=db first");
  const { userId, buyer, nordwind, baltic } = state.ids;

  const minutes = Number(process.env.MINUTES ?? 40);
  const stamp = new Date().toISOString().slice(11, 16).replace(":", "");
  const key = `selfbid-${stamp}`;
  const title = `Pallet racking inspection, 9 sites (open until ${new Date(
    Date.now() + minutes * 60_000,
  )
    .toISOString()
    .slice(11, 16)}Z)`;

  log(`\n── minting ${key}: bidding open for ${minutes} minutes`);

  const req = await createRequest(userId, {
    orgId: buyer,
    type: "RFQ",
    title,
    description:
      "Annual statutory racking inspection across nine sites, to SEMA guidelines, with a written report and a risk-rated action list per site. Price for the full round. Nothing has been bid on this tender: it exists so you can seal a bid yourself and then reveal it.",
    inviteOnly: true,
  });
  log(`   request ${req.id}`);

  for (const org of [nordwind, baltic]) await invite(userId, buyer, req.id, org);
  for (const d of docsFor({ title, description: "Racking inspection", type: "RFQ" })) {
    await addPackDocument(userId, buyer, { ...d, requestId: req.id });
  }

  const deadlineAt = new Date(Date.now() + minutes * 60_000);
  const { manifestRoot } = await publishPack(userId, buyer, {
    requestId: req.id,
    deadlineAt,
    rubricHash: RUBRIC_HASH,
  });
  await setStatus(userId, buyer, req.id, "open");
  for (const org of [nordwind, baltic]) {
    await acknowledgePack(userId, org, { requestId: req.id, ordinal: 1 });
  }
  log(`   pack published, root ${manifestRoot}, closes ${deadlineAt.toISOString()}`);

  const bidDeadline = BigInt(Math.floor(deadlineAt.getTime() / 1000));
  const buyerAccount = privateKeyToAccount(env.BUYER_PK);
  const buyerWallet = createWalletClient({
    account: buyerAccount,
    chain: arcTestnet,
    transport,
  });
  const stake = (BUDGET * BigInt(STAKE_BPS)) / 10_000n;

  await send(
    buyerWallet,
    {
      address: env.USDC_ADDRESS,
      abi: ERC20_APPROVE_ABI,
      functionName: "approve",
      args: [REGISTRY, BUDGET + stake],
      chain: arcTestnet,
      account: buyerAccount,
    },
    "approve escrow",
  );

  const before = await publicClient.readContract({
    address: REGISTRY,
    abi: RFQRegistryAbi,
    functionName: "rfqCount",
  });
  const tx = await send(
    buyerWallet,
    {
      address: REGISTRY,
      abi: RFQRegistryAbi,
      functionName: "createRFQ",
      args: [
        {
          rubricHash: RUBRIC_HASH,
          metadataHash: manifestRoot,
          category: toHex("rfq", { size: 32 }),
          region: toHex("global", { size: 32 }),
          budget: BUDGET,
          depositAmount: DEPOSIT,
          buyerStakeBps: STAKE_BPS,
          bidDeadline,
          // The reveal window is four hours and the award window three days, so a bid sealed now
          // can be revealed at leisure once bidding closes.
          revealDeadline: bidDeadline + 4n * 60n * 60n,
          awardDeadline: bidDeadline + 3n * 24n * 60n * 60n,
          retentionBps: 0,
          deliveryWindow: DELIVERY_WINDOW,
          acceptanceWindow: ACCEPTANCE_WINDOW,
          transitWindow: 0,
          bidMode: 0,
          milestoneBps: [10_000],
          requiresProposal: false,
          invitees: [env.SUPPLIER_1_ADDRESS, env.SUPPLIER_2_ADDRESS],
          requiresQualification: false,
          metadataURI: "",
        },
      ],
      chain: arcTestnet,
      account: buyerAccount,
    },
    "createRFQ",
  );
  const rfqId = Number(before) + 1;

  await recordChainTender(userId, buyer, {
    requestId: req.id,
    chainNamespace: "eip155",
    chainId: CHAIN_ID,
    registry: REGISTRY.toLowerCase(),
    rfqId: BigInt(rfqId),
    tenderId: null,
    txHash: tx.toLowerCase(),
  });

  state.requests[key] = {
    requestId: req.id,
    rfqId,
    manifestRoot,
    deadlineAt: Number(bidDeadline),
    createTx: tx,
    want: `Bidding — yours to seal, closes ${deadlineAt.toISOString()}`,
  };
  saveState(state);

  log(`\n   rfq ${rfqId}, phase ${await phaseOf(rfqId)}`);
  log(`   bid here: /app/<org>/requests/${req.id}/bid`);
  log(`   connect ${env.SUPPLIER_1_ADDRESS} as Nordwind, or ${env.SUPPLIER_2_ADDRESS} as Baltic`);
  log(`   bidding closes ${deadlineAt.toISOString()}; reveal is open for four hours after that`);
}

// ───────────────────────── STAGE=status ─────────────────────────

async function stageStatus() {
  const state = loadState();
  const now = await chainNow();
  log(`\nchain time ${now}  (${new Date(now * 1000).toISOString()})\n`);
  log("key        rfq  phase      wanted");
  log("─".repeat(92));
  for (const t of TENDERS) {
    const r = state.requests?.[t.key];
    if (!r) {
      log(`${t.key.padEnd(10)}  —    —          ${t.want}`);
      continue;
    }
    const phase = r.rfqId ? await phaseOf(r.rfqId) : "—";
    log(`${t.key.padEnd(10)} ${String(r.rfqId ?? "—").padEnd(4)} ${phase.padEnd(10)} ${t.want}`);
  }
  for (const t of OFF_CHAIN) {
    log(`${t.key.padEnd(10)}  —    (db only)  ${t.want}`);
  }
  // Anything STAGE=selfbid minted. Keyed by the minute it was created, so it is not in TENDERS.
  const known = new Set([...TENDERS, ...OFF_CHAIN].map((t) => t.key));
  for (const [key, r] of Object.entries(state.requests ?? {})) {
    if (known.has(key)) continue;
    const phase = r.rfqId ? await phaseOf(r.rfqId) : "—";
    log(`${key.padEnd(10)} ${String(r.rfqId ?? "—").padEnd(4)} ${phase.padEnd(10)} ${r.want}`);
  }
  log("");
  // Inside `withTenant`, as the buyer. A bare `pool.query` here returned nothing and was right to:
  // row-level security shows a session with no acting user no requests at all.
  const rows = await withTenant(state.ids.userId, state.ids.buyer, async (q) => {
    const res = await q.query(
      `SELECT r.title, r.type, r.status, count(ct.id) AS links
         FROM requests r LEFT JOIN chain_tenders ct ON ct.request_id = r.id
        GROUP BY r.id, r.title, r.type, r.status, r.created_at ORDER BY r.created_at`,
    );
    return res.rows;
  });
  log("requests this buyer can see:");
  for (const x of rows) {
    log(`  ${x.type}  ${x.status.padEnd(10)} ${x.links > 0 ? "on chain" : "        "}  ${x.title}`);
  }
}

// ───────────────────────── main ─────────────────────────

// ───────────────────────── STAGE=deliver ─────────────────────────

const ENGAGEMENT_STATES = [
  "None",
  "Active",
  "Completed",
  "Rejected",
  "Disputed",
  "Resolved",
  "Abandoned",
];
const JOB_STATES = ["Open", "Funded", "Submitted", "Completed", "Rejected", "Expired"];

/**
 * What the supplier hands over. A real deliverable hash commits to the actual artefact — a signed
 * installation certificate, a packing list, a test report — and the counterparty checks it against
 * the file they were sent. This one commits to nothing but itself, which is the honest limit of a
 * fixture: it proves the escrow moves on a hash, not that anything was built.
 */
const deliverableFor = (rfqId, milestone) =>
  `0x${sha256(Buffer.from(`sealedrfq.demo.deliverable|${rfqId}|${milestone}`, "utf8"))}`;

/**
 * Carry an awarded tender through delivery to a completed engagement, milestone by milestone.
 *
 * WHY THIS STAGE HAD TO EXIST. `award` already starts the engagement — the registry calls
 * `adapter.startEngagement` inside `award()`, funds the first milestone's job and opens it. So the
 * seed has always left every awarded tender sitting at "funded, awaiting delivery", and the one
 * thing a procurement demo most needs to show — that the money actually reaches the supplier when
 * the work lands — was the one thing no stage performed. `/delivery` rendered a real page about a
 * contract on which nothing had ever happened.
 *
 * THE LOOP READS THE CHAIN RATHER THAN COUNTING. Each pass asks the adapter what the engagement
 * says and the ACP what the job says, then does the single next thing those two answers allow:
 * a funded job is one the supplier delivers against, a submitted one is the buyer's to accept, and
 * anything else ends the tender's turn. That is what makes the stage resumable — interrupt it
 * after milestone two and the next run reads "milestone three, funded" and carries on — and it is
 * also why it cannot run ahead of the contracts: every transition is the contracts' to permit.
 *
 * TWO DIFFERENT WALLETS, WHICH IS THE POINT. The supplier submits and the buyer accepts; neither
 * can do the other's half. `acceptMilestone` is `_requireReviewer`, so the buyer's key signs it,
 * and `submit` is `msg.sender != job.provider -> Unauthorized`. A fixture that drove both sides
 * from one key would prove nothing about the control that matters here.
 *
 * WHAT IT DOES NOT DO. It never rejects a milestone, never disputes one and never lets one lapse.
 * Those paths are real and the adapter implements all three; they are just not what a demo of the
 * successful path should leave behind in the database. `STAGE=status` will show the engagement as
 * Completed, which is the claim being made.
 */
async function stageDeliver() {
  const env = readTestnetEnv();
  const state = loadState();
  const pk = { s1: env.SUPPLIER_1_PK, s2: env.SUPPLIER_2_PK, s3: env.SUPPLIER_3_PK };

  const buyerAccount = privateKeyToAccount(env.BUYER_PK);
  const buyerWallet = createWalletClient({ account: buyerAccount, chain: arcTestnet, transport });

  // Resolved from the registry rather than pasted in: the deployment json lists the adapter under
  // `reused`, and a seed that hard-codes an address it did not read is a seed that silently drives
  // the wrong contract the first time one is redeployed.
  const adapter = await publicClient.readContract({
    address: REGISTRY,
    abi: RFQRegistryAbi,
    functionName: "adapter",
  });
  const acp = await publicClient.readContract({
    address: adapter,
    abi: SealedRFQAdapterAbi,
    functionName: "acp",
  });
  log(`   adapter ${adapter}`);
  log(`   acp     ${acp}`);

  const engagementOf = (rfqId) =>
    publicClient.readContract({
      address: adapter,
      abi: SealedRFQAdapterAbi,
      functionName: "getEngagement",
      args: [BigInt(rfqId)],
    });

  const settled = [];

  for (const t of TENDERS.filter((x) => x.deliver && wanted(x.key))) {
    const r = state.requests?.[t.key];
    if (!r?.rfqId) {
      log(`   ${t.key}: no rfq yet — run STAGE=create`);
      continue;
    }
    const supplierKey = pk[t.awardTo];
    if (!supplierKey) throw new Error(`${t.key}: awardTo "${t.awardTo}" has no key`);
    const supplierAccount = privateKeyToAccount(supplierKey);
    const supplierWallet = createWalletClient({
      account: supplierAccount,
      chain: arcTestnet,
      transport,
    });

    log(`\n   ${t.key}: rfq ${r.rfqId}`);

    // Bounded so a contract state this stage does not understand ends the run instead of spinning.
    // Two transactions per milestone, plus slack.
    for (let step = 0; step < 32; step++) {
      const e = await engagementOf(r.rfqId);
      const status = ENGAGEMENT_STATES[e.status] ?? `unknown(${e.status})`;

      if (status === "None") {
        log(`   ${t.key}: no engagement — the tender is not awarded yet`);
        break;
      }
      if (status !== "Active") {
        log(`   ${t.key}: engagement ${status}`);
        if (status === "Completed") {
          settled.push({ key: t.key, buyer: e.buyer, supplier: e.supplier });
        }
        break;
      }

      const milestone = Number(e.currentMilestone) + 1;
      const of = `${milestone}/${e.milestoneCount}`;
      const job = await publicClient.readContract({
        address: acp,
        abi: AgenticCommerceAbi,
        functionName: "getJob",
        args: [e.currentJobId],
      });
      const jobStatus = JOB_STATES[job.status] ?? `unknown(${job.status})`;

      if (jobStatus === "Funded" || jobStatus === "Open") {
        if (job.provider.toLowerCase() !== supplierAccount.address.toLowerCase()) {
          log(`   ${t.key}: job ${e.currentJobId} belongs to ${job.provider}, not the seeded`);
          log("          supplier — refusing to guess which key should deliver");
          break;
        }
        await send(
          supplierWallet,
          {
            address: acp,
            abi: AgenticCommerceAbi,
            functionName: "submit",
            args: [e.currentJobId, deliverableFor(r.rfqId, milestone), "0x"],
            chain: arcTestnet,
            account: supplierAccount,
          },
          `supplier delivers milestone ${of}`,
        );
        continue;
      }

      if (jobStatus === "Submitted") {
        await send(
          buyerWallet,
          {
            address: adapter,
            abi: SealedRFQAdapterAbi,
            functionName: "acceptMilestone",
            args: [BigInt(r.rfqId), toHex(`milestone ${milestone} accepted`, { size: 32 })],
            chain: arcTestnet,
            account: buyerAccount,
          },
          `buyer accepts milestone ${of} — payment released`,
        );
        continue;
      }

      log(`   ${t.key}: milestone ${of} job ${e.currentJobId} is ${jobStatus}; nothing to do here`);
      break;
    }

    const e = await engagementOf(r.rfqId);
    log(
      `   ${t.key}: engagement ${ENGAGEMENT_STATES[e.status]}, ` +
        `milestone ${e.currentMilestone}/${e.milestoneCount}, ` +
        `retention held ${usdc(e.retentionHeld)}`,
    );
    r.engagement = ENGAGEMENT_STATES[e.status];
    r.milestonesPaid = Number(e.currentMilestone);
    saveState(state);
  }

  // ── the money, which is the only part a reader will check
  //
  // The adapter pays by CREDIT, not by transfer: `_release` books an amount the payee withdraws
  // later. Until somebody calls `withdraw()` the supplier's wallet is unchanged, so a demo that
  // stopped at "Completed" would show a contract claiming it had paid and a balance disagreeing.
  const signers = new Map(
    [env.BUYER_PK, env.SUPPLIER_1_PK, env.SUPPLIER_2_PK, env.SUPPLIER_3_PK]
      .filter(Boolean)
      .map((key) => {
        const account = privateKeyToAccount(key);
        return [
          account.address.toLowerCase(),
          { account, wallet: createWalletClient({ account, chain: arcTestnet, transport }) },
        ];
      }),
  );

  for (const who of settled) {
    for (const [role, address] of [
      ["supplier", who.supplier],
      ["buyer", who.buyer],
    ]) {
      const credit = await publicClient.readContract({
        address: adapter,
        abi: SealedRFQAdapterAbi,
        functionName: "withdrawable",
        args: [address],
      });
      log(`   ${who.key}: ${role} ${address} has ${usdc(credit)} to withdraw`);
      if (credit === 0n) continue;
      const signer = signers.get(address.toLowerCase());
      if (!signer) {
        // Not a failure: the credit is the payee's and stays theirs until they claim it.
        log(`   ${who.key}: no key here for ${address}, so the credit stays unclaimed`);
        continue;
      }
      await send(
        signer.wallet,
        {
          address: adapter,
          abi: SealedRFQAdapterAbi,
          functionName: "withdraw",
          args: [],
          chain: arcTestnet,
          account: signer.account,
        },
        `${role} withdraws ${usdc(credit)}`,
      );
    }
  }

  log("\n── deliver stage complete");
}

const STAGES = {
  db: stageDb,
  wallets: stageWallets,
  extend: stageExtend,
  create: stageCreate,
  settle: stageSettle,
  selfbid: stageSelfbid,
  commit: stageCommit,
  reveal: stageReveal,
  award: stageAward,
  deliver: stageDeliver,
  status: stageStatus,
};

const stage = process.env.STAGE ?? "status";
const fn = STAGES[stage];
if (!fn) {
  console.error(`unknown STAGE "${stage}". One of: ${Object.keys(STAGES).join(", ")}`);
  process.exit(1);
}

try {
  await fn();
} catch (e) {
  console.error(`\nSTAGE=${stage} failed: ${e.message}`);
  if (process.env.VERBOSE) console.error(e);
  process.exitCode = 1;
} finally {
  await pool.end();
}
