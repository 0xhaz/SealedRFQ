import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { eq, sql } from "drizzle-orm";
import { type Abi, encodeAbiParameters, keccak256, parseAbiParameters, parseEventLogs } from "viem";
import { db, schema } from "../../db/index.js";
import { ChainService } from "../chain/chain.service.js";

/**
 * Two Arc RPC limits shape this indexer, and one of them lies about itself.
 *
 * 1. `eth_getLogs` rejects a topic filter that ORs more than ~8 event signatures, reporting it as
 *    "requested range too large" no matter how narrow the block span is (measured 2026-09-20:
 *    8 topics fine, 12 refused, even across 120 blocks). viem's getContractEvents sends every
 *    event in the ABI as one topic array — 14 for the registry — so it could never succeed. We
 *    therefore filter by address only and decode locally.
 * 2. The block span genuinely is limited, so chunks adapt: halve on rejection, ease back up after.
 */
const MAX_CHUNK = 5_000n;
const MIN_CHUNK = 128n;
const POLL_MS = Number(process.env.INDEXER_POLL_MS ?? 4_000);
/**
 * Pause between chunks while backfilling. Arc's public RPC is behind Cloudflare and returns 429
 * under a tight loop, which also starves anything else using the same endpoint (a deploy script,
 * the web app). Backfilling a few seconds slower is not worth rate-limiting the whole project.
 */
const CHUNK_PAUSE_MS = Number(process.env.INDEXER_CHUNK_PAUSE_MS ?? 250);
/**
 * How long a silence has to last before the indexer is considered stuck rather than busy.
 *
 * Generous on purpose: a backfill still counts as healthy because each chunk advances the cursor,
 * so a pass that is minutes from the head reports fine. What this catches is the opposite case —
 * an indexer that has stopped advancing at all.
 */
const STALE_MS = Math.max(POLL_MS * 5, 60_000);

const label = (hex: string) =>
  Buffer.from(hex.slice(2).replace(/(00)+$/, ""), "hex")
    .toString("utf8")
    .replace(/[^\x20-\x7e]/g, "");

/**
 * Reads the contracts' events into SQLite so the web app and MCP tools can query history without
 * scanning the chain. Arc produces ~11 blocks a second, so a full rescan is never an option: the
 * cursor is persisted and only new blocks are read.
 *
 * Note both USDC Transfer events exist on Arc (EIP-7708 native at 18 decimals and the ERC-20 view
 * at 6). We index neither — balances come from contract state — which sidesteps double counting.
 */
@Injectable()
export class IndexerService implements OnModuleInit {
  private readonly log = new Logger(IndexerService.name);
  private running = false;
  private chunk = MAX_CHUNK;
  /**
   * Whether this process indexes at all, read once so a later env change cannot make the health
   * report disagree with what the loop is doing.
   */
  readonly enabled = process.env.INDEXER_ENABLED !== "false";
  private startedAt = Date.now();
  private lastSuccessAt: number | null = null;
  private lastError: string | null = null;
  private headBlock: number | null = null;

  /**
   * Where a fresh index begins.
   *
   * The deployment file's `startBlock` is the honest default: the block the registry was deployed
   * in, so nothing that ever happened to it is missed. `INDEXER_START_BLOCK` overrides it because
   * on a public RPC the two are not the same question. Arc testnet produces about eleven blocks a
   * second, so a registry that has been live a month is five million blocks of backfill, and a
   * rate-limited endpoint will not deliver that today whatever the file says.
   *
   * A later start means the board and the supplier history begin there, and tenders created before
   * it are invisible to this agent — which is a real loss and the reason it is stated in the log
   * line below rather than left to be discovered. It never changes what the contracts hold.
   */
  private readonly startBlock: number;

  constructor(private readonly chain: ChainService) {
    const override = process.env.INDEXER_START_BLOCK;
    const parsed = override === undefined ? null : Number(override);
    if (parsed !== null && (!Number.isSafeInteger(parsed) || parsed < 0)) {
      // A typo here would otherwise become `NaN`, which compares false against every block and
      // leaves the loop reading nothing while reporting success.
      throw new Error(`INDEXER_START_BLOCK is not a block number: ${override}`);
    }
    this.startBlock = parsed ?? this.chain.deployment.startBlock;
  }

  onModuleInit() {
    if (!this.enabled) {
      // Said out loud. Left as a bare `return`, a deployment with INDEXER_ENABLED=false looks
      // exactly like a working one — the board is empty, the logs are clean, and the only clue is
      // a block number of zero that could equally mean "started a second ago".
      this.log.warn(
        "INDEXER_ENABLED=false — not indexing. The board and supplier stats will stay empty.",
      );
      return;
    }
    const deployed = this.chain.deployment.startBlock;
    this.log.log(`indexing from block ${this.startBlock} on chain ${this.chain.chainId}`);
    if (this.startBlock > deployed) {
      this.log.warn(
        `INDEXER_START_BLOCK skips blocks ${deployed}-${this.startBlock - 1}: anything the registry did before block ${this.startBlock} will not appear on the board or in supplier history`,
      );
    }
    void this.loop();
  }

  /**
   * What the indexer is actually doing, for `/health`.
   *
   * A cursor of zero is reported as `null` rather than 0, because the two mean different things: no
   * row at all is an indexer that has never completed a chunk, which is the failure worth paging
   * about, and block 0 is a legitimate position on a chain that has only just started.
   */
  status() {
    const row = db.select().from(schema.cursor).where(eq(schema.cursor.id, 1)).get();
    const indexedBlock = row?.lastBlock ?? null;
    const lag =
      this.headBlock !== null && indexedBlock !== null ? this.headBlock - indexedBlock : null;
    const silentFor = Date.now() - (this.lastSuccessAt ?? this.startedAt);
    /*
     * Two ways to be stuck, and they do not deserve the same patience.
     *
     * A pass that has never once succeeded and has already recorded an error is broken now, not
     * possibly-slow — a wrong chain id or an unreachable RPC will fail identically on the
     * thousandth attempt, and waiting out the stale window before admitting it only delays the
     * rollback. Having succeeded at least once, the grace period applies: a backfill advances the
     * cursor on every chunk, so silence past that window means it stopped rather than slowed.
     */
    const brokenFromTheStart =
      this.enabled && this.lastSuccessAt === null && this.lastError !== null;
    const stuck = brokenFromTheStart || (this.enabled && silentFor > STALE_MS);
    return {
      enabled: this.enabled,
      indexedBlock,
      headBlock: this.headBlock,
      startBlock: this.startBlock,
      // Reported separately so /health shows when the two differ: an index that starts late is a
      // deliberate choice, and it must not be mistaken for the whole of the registry's history.
      deployedAtBlock: this.chain.deployment.startBlock,
      lag,
      // A backfill is caught up when it is within one chunk of the head.
      caughtUp: lag !== null ? BigInt(lag) <= this.chunk : null,
      lastSuccessAt: this.lastSuccessAt ? new Date(this.lastSuccessAt).toISOString() : null,
      lastError: this.lastError,
      ok: !stuck,
      reason: !this.enabled
        ? // Not a failure — an API-only replica is a legitimate deployment — but said in the
          // payload rather than left for someone to infer from a false.
          "indexing is switched off (INDEXER_ENABLED=false), so history will not advance"
        : stuck
          ? this.lastSuccessAt === null
            ? `the indexer has not completed a pass since starting${this.lastError ? `: ${this.lastError}` : ""}`
            : `the indexer has not advanced for ${Math.round(silentFor / 1000)}s${this.lastError ? `: ${this.lastError}` : ""}`
          : null,
    };
  }

  private async loop() {
    while (true) {
      try {
        await this.tick();
        this.lastSuccessAt = Date.now();
        this.lastError = null;
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e);
        if (this.isRateLimited(e)) {
          this.log.warn("RPC rate-limited the indexer; backing off for 30s");
          await new Promise((r) => setTimeout(r, 30_000));
        } else {
          this.log.warn(`indexer tick failed: ${e instanceof Error ? e.message : e}`);
        }
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const latest = await this.chain.publicClient.getBlockNumber();
      this.headBlock = Number(latest);
      let from = BigInt(this.cursor() || this.startBlock);
      /*
       * A start block beyond the head is not a quiet chain, it is the wrong deployment file — the
       * usual cause being an ARC_CHAIN_ID that does not match the contracts the agent loaded. The
       * loop below would simply not execute, tick would return successfully, and the indexer would
       * report healthy forever while indexing nothing. So it is raised rather than skipped.
       */
      if (from > latest) {
        throw new Error(
          `start block ${from} is ahead of chain head ${latest}: deployment ${this.chain.deployment.chainId} does not belong to this RPC`,
        );
      }
      while (from <= latest) {
        const to = from + this.chunk - 1n > latest ? latest : from + this.chunk - 1n;
        try {
          await this.readRange(from, to);
        } catch (e) {
          if (this.isRangeTooLarge(e) && this.chunk > MIN_CHUNK) {
            this.chunk = this.chunk / 2n > MIN_CHUNK ? this.chunk / 2n : MIN_CHUNK;
            this.log.log(`RPC refused the range; retrying with ${this.chunk}-block chunks`);
            continue; // same `from`, smaller span
          }
          throw e;
        }
        this.setCursor(to);
        from = to + 1n;
        if (from <= latest) await new Promise((r) => setTimeout(r, CHUNK_PAUSE_MS));
        // Creep back up so a single busy moment does not pin us at the floor forever.
        if (this.chunk < MAX_CHUNK)
          this.chunk = this.chunk * 2n > MAX_CHUNK ? MAX_CHUNK : this.chunk * 2n;
      }
    } finally {
      this.running = false;
    }
  }

  private isRangeTooLarge(e: unknown) {
    const msg = e instanceof Error ? `${e.message}` : String(e);
    return /range too large|limit exceeded|too many|query timeout|-32012/i.test(msg);
  }

  /** Back off hard on 429 so the indexer never starves the rest of the project of RPC. */
  private isRateLimited(e: unknown) {
    const msg = e instanceof Error ? `${e.message}` : String(e);
    return /rate limit|429|-32005/i.test(msg);
  }

  private cursor(): number {
    const row = db.select().from(schema.cursor).where(eq(schema.cursor.id, 1)).get();
    return row?.lastBlock ?? 0;
  }

  private setCursor(block: bigint) {
    db.insert(schema.cursor)
      .values({ id: 1, lastBlock: Number(block) })
      .onConflictDoUpdate({ target: schema.cursor.id, set: { lastBlock: Number(block) } })
      .run();
  }

  /** Address-only filter, decoded client-side (see the topic-limit note above). */
  private async logsFor(
    contract: { address: `0x${string}`; abi: readonly unknown[] },
    fromBlock: bigint,
    toBlock: bigint,
  ) {
    const logs = await this.chain.publicClient.getLogs({
      address: contract.address,
      fromBlock,
      toBlock,
    });
    return parseEventLogs({ abi: contract.abi as Abi, logs, strict: false });
  }

  private async readRange(fromBlock: bigint, toBlock: bigint) {
    const [registryLogs, adapterLogs, attestLogs] = await Promise.all([
      this.logsFor(this.chain.registry, fromBlock, toBlock),
      this.logsFor(this.chain.adapter, fromBlock, toBlock),
      this.logsFor(this.chain.attestationLog, fromBlock, toBlock),
    ]);

    /*
     * THE BLOCK TIMESTAMPS, FETCHED BEFORE ANY ROW IS WRITTEN. A log carries its height and not its
     * time, and every duration this record exists to report is a subtraction of two times. Events
     * are sparse — a 5,000-block chunk usually holds a handful — so this is a few `eth_getBlock`
     * calls per chunk, not one per block.
     *
     * IT THROWS RATHER THAN WRITING A ROW WITH NO TIME. `readRange`'s caller does not advance the
     * cursor when it throws, so the chunk is retried and the record stays complete. The alternative
     * — writing the row and leaving the timestamp null — would advance past a block whose events are
     * permanently timeless, and the gap would be invisible afterwards.
     */
    const times = await this.blockTimes([...registryLogs, ...adapterLogs, ...attestLogs]);
    const at = (l: { blockNumber?: bigint | null }) => {
      const t = l.blockNumber == null ? undefined : times.get(l.blockNumber);
      if (t === undefined) throw new Error(`no block timestamp for block ${l.blockNumber}`);
      return t;
    };

    for (const l of registryLogs) this.applyRegistry(l, at(l));
    for (const l of adapterLogs) this.applyAdapter(l, at(l));
    for (const l of attestLogs) this.applyAttestation(l, at(l));

    const total = registryLogs.length + adapterLogs.length + attestLogs.length;
    if (total) this.log.log(`indexed ${total} events in blocks ${fromBlock}–${toBlock}`);
  }

  /**
   * Unix seconds for every distinct block these logs sit in.
   *
   * Distinct, because a transaction that emits six events emits them all in one block and asking
   * six times would be six round-trips for one answer. Sequential rather than parallel: Arc's
   * public RPC is behind Cloudflare and returns 429 under a tight loop, which the chunk pause above
   * exists to avoid, and a handful of calls does not need the concurrency.
   */
  private async blockTimes(
    logs: ReadonlyArray<{ blockNumber?: bigint | null }>,
  ): Promise<Map<bigint, number>> {
    const times = new Map<bigint, number>();
    const wanted = new Set<bigint>();
    for (const l of logs) if (l.blockNumber != null) wanted.add(l.blockNumber);
    for (const blockNumber of wanted) {
      const block = await this.chain.publicClient.getBlock({ blockNumber });
      times.set(blockNumber, Number(block.timestamp));
    }
    return times;
  }

  // biome-ignore lint/suspicious/noExplicitAny: viem's decoded log union is per-event
  private applyRegistry(l: any, at: number) {
    const a = l.args ?? {};
    switch (l.eventName) {
      case "RFQCreated":
        db.insert(schema.rfqs)
          .values({
            id: Number(a.rfqId),
            buyer: a.buyer,
            category: label(a.category ?? "0x"),
            budget: String(a.budget),
            depositAmount: String(a.depositAmount),
            buyerStake: String(a.buyerStake),
            rubricHash: a.rubricHash,
            metadataURI: a.metadataURI ?? "",
            requiresProposal: Boolean(a.requiresProposal),
            bidDeadline: Number(a.bidDeadline),
            revealDeadline: Number(a.revealDeadline),
            awardDeadline: Number(a.awardDeadline),
            createdTx: l.transactionHash,
            createdBlock: Number(l.blockNumber),
            createdAt: at,
          })
          .onConflictDoNothing()
          .run();
        break;
      case "BidCommitted":
        db.insert(schema.bids)
          .values({
            rfqId: Number(a.rfqId),
            bidder: a.bidder,
            commitHash: a.commitHash,
            committedTx: l.transactionHash,
            committedBlock: Number(l.blockNumber),
            committedAt: at,
          })
          .onConflictDoUpdate({
            target: [schema.bids.rfqId, schema.bids.bidder],
            set: {
              commitHash: a.commitHash,
              committedTx: l.transactionHash,
              committedBlock: Number(l.blockNumber),
              committedAt: at,
            },
          })
          .run();
        break;
      case "BidRevealed":
        db.update(schema.bids)
          .set({
            revealed: true,
            price: String(a.price),
            deliverySeconds: Number(a.deliverySeconds),
            proposalHash: a.proposalHash ?? null,
            revealedTx: l.transactionHash,
            revealedBlock: Number(l.blockNumber),
            revealedAt: at,
          })
          .where(
            sql`${schema.bids.rfqId} = ${Number(a.rfqId)} and ${schema.bids.bidder} = ${a.bidder}`,
          )
          .run();
        break;
      case "RFQAwarded":
        db.update(schema.rfqs)
          .set({
            winner: a.winner,
            awardPrice: String(a.price),
            evaluationHash: a.evaluationHash,
          })
          .where(eq(schema.rfqs.id, Number(a.rfqId)))
          .run();
        break;
      default:
        break;
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: viem's decoded log union is per-event
  private applyAdapter(l: any, at: number) {
    const a = l.args ?? {};
    const rfqId = Number(a.rfqId);
    const block = Number(l.blockNumber);
    switch (l.eventName) {
      case "EngagementStarted":
        db.insert(schema.engagements)
          .values({
            rfqId,
            supplier: a.supplier,
            price: String(a.price),
            milestoneCount: Number(a.milestones),
            startedTx: l.transactionHash,
            startedBlock: block,
            startedAt: at,
          })
          .onConflictDoNothing()
          .run();
        break;
      case "MilestoneFunded":
        db.insert(schema.milestones)
          .values({
            rfqId,
            idx: Number(a.index),
            jobId: String(a.jobId),
            jobBudget: String(a.jobBudget),
            retention: String(a.retention),
            fundedTx: l.transactionHash,
            fundedBlock: block,
            fundedAt: at,
          })
          .onConflictDoNothing()
          .run();
        break;
      case "MilestoneSubmitted":
        this.updateMilestone(rfqId, Number(a.index), {
          state: "Submitted",
          deliverable: a.deliverable,
          submittedTx: l.transactionHash,
          submittedBlock: block,
          submittedAt: at,
        });
        break;
      case "MilestoneAccepted":
        this.updateMilestone(rfqId, Number(a.index), {
          state: "Accepted",
          reason: a.reason,
          automatic: Boolean(a.automatic),
          settledTx: l.transactionHash,
          settledBlock: block,
          settledAt: at,
        });
        break;
      case "MilestoneRejected":
        this.updateMilestone(rfqId, Number(a.index), {
          state: "Rejected",
          reason: a.reason,
          settledTx: l.transactionHash,
          settledBlock: block,
          settledAt: at,
        });
        db.update(schema.engagements)
          .set({ status: "Rejected" })
          .where(eq(schema.engagements.rfqId, rfqId))
          .run();
        break;
      /*
       * THE FIVE EVENTS THE ADAPTER EMITS AND THIS RECORD COULD NOT SEE. Each is a behaviour with a
       * payment consequence, which is the only kind of fact this record is for.
       */
      case "ReceiptConfirmed":
        // The costly omission. A buyer who acknowledges arrival starts their own inspection clock;
        // one who says nothing has it started for them from the transit allowance. So silence is a
        // distinct, observable act with a different payment consequence — and it was invisible.
        this.updateMilestone(rfqId, Number(a.milestone), {
          receiptConfirmedAt: Number(a.at),
          receiptTx: l.transactionHash,
        });
        break;
      case "DeliveryExtended":
        /*
         * ONE ROW PER EXTENSION, KEYED BY ITS TRANSACTION, because the count and the final deadline
         * are different facts and only one of them can be an increment safely. The cursor advances
         * after a chunk is applied, so a process that dies in between re-applies it — and a counter
         * would then claim extensions the buyer never granted. The row is idempotent; the deadline
         * below is a set, which also is.
         */
        db.insert(schema.deliveryExtensions)
          .values({
            tx: l.transactionHash,
            rfqId,
            idx: Number(a.milestone),
            newDeadline: Number(a.newDeadline),
            at,
          })
          .onConflictDoNothing()
          .run();
        this.updateMilestone(rfqId, Number(a.milestone), {
          extendedTo: Number(a.newDeadline),
        });
        break;
      case "DisputeRaised":
        db.update(schema.engagements)
          .set({ status: "Disputed", disputeRaisedAt: at, disputeTx: l.transactionHash })
          .where(eq(schema.engagements.rfqId, rfqId))
          .run();
        break;
      case "DisputeResolved":
        // An arbiter split the escrow. `reason` is a bytes32 like the accept and reject reasons, so
        // it is resolvable only if a memo was published for it — recorded either way, because a
        // record that shows money moved and cannot show why is the worse of the two.
        db.update(schema.engagements)
          .set({
            status: "Resolved",
            settledToSupplier: String(a.toSupplier),
            settledToBuyer: String(a.toBuyer),
            disputeReason: a.reason,
            endedAt: at,
            endedTx: l.transactionHash,
          })
          .where(eq(schema.engagements.rfqId, rfqId))
          .run();
        break;
      case "RejectionFinalized":
        // A rejection nobody challenged, now settled in the buyer's favour. Distinguishable from a
        // disputed one only because `DisputeRaised` above is indexed too.
        db.update(schema.engagements)
          .set({
            status: "Resolved",
            settledToBuyer: String(a.toBuyer),
            endedAt: at,
            endedTx: l.transactionHash,
          })
          .where(eq(schema.engagements.rfqId, rfqId))
          .run();
        break;
      case "EngagementCompleted":
        db.update(schema.engagements)
          .set({
            status: "Completed",
            // What the final acceptance actually paid out. `toSupplier` is the retention held back
            // across every milestone plus the performance stake, so a reader can check it against
            // the sum of `milestones.retention` — which is how "did the retention come back" stops
            // being a question this record cannot answer.
            settledToSupplier: String(a.toSupplier),
            settledToBuyer: String(a.toBuyer),
            endedAt: at,
            endedTx: l.transactionHash,
          })
          .where(eq(schema.engagements.rfqId, rfqId))
          .run();
        break;
      case "EngagementAbandoned":
        db.update(schema.engagements)
          .set({
            status: "Abandoned",
            settledToSupplier: String(a.toSupplier),
            settledToBuyer: String(a.toBuyer),
            endedAt: at,
            endedTx: l.transactionHash,
          })
          .where(eq(schema.engagements.rfqId, rfqId))
          .run();
        break;
      default:
        break;
    }
  }

  private updateMilestone(rfqId: number, idx: number, set: Record<string, unknown>) {
    db.update(schema.milestones)
      .set(set)
      .where(sql`${schema.milestones.rfqId} = ${rfqId} and ${schema.milestones.idx} = ${idx}`)
      .run();
  }

  // biome-ignore lint/suspicious/noExplicitAny: viem's decoded log union is per-event
  private applyAttestation(l: any, at: number) {
    // The log also emits AccessControl and KindRoleSet events; only Attested carries a memo hash.
    if (l.eventName !== "Attested") return;
    const a = l.args ?? {};
    const subjectId = String(a.subjectId);
    db.insert(schema.attestations)
      .values({
        subjectId,
        payloadHash: a.payloadHash,
        kind: label(a.kind ?? "0x"),
        actor: a.actor,
        model: label(a.model ?? "0x"),
        tx: l.transactionHash,
        // THE TIMESTAMP, not the height. This column read `Number(l.blockNumber)` — a height under
        // a name every consumer takes for a time. The height now has its own column.
        ts: at,
        block: Number(l.blockNumber),
        ...this.resolveSubject(subjectId),
      })
      .onConflictDoNothing()
      .run();
  }

  /**
   * An attestation's subject is either an RFQ id (bid evaluations) or
   * keccak256(rfqId, winner) (award decisions, which bind the recommendation to one bidder).
   * Recover the RFQ either way so the API can answer "show me the reasoning for RFQ n".
   */
  private resolveSubject(subjectId: string): { rfqId?: number; winner?: string } {
    const asNumber = Number(subjectId);
    if (Number.isSafeInteger(asNumber) && asNumber > 0 && asNumber < 2 ** 32) {
      return { rfqId: asNumber };
    }
    const pairs = db
      .select({ rfqId: schema.bids.rfqId, bidder: schema.bids.bidder })
      .from(schema.bids)
      .all();
    for (const { rfqId, bidder } of pairs) {
      const subject = BigInt(
        keccak256(
          encodeAbiParameters(parseAbiParameters("uint256, address"), [
            BigInt(rfqId),
            bidder as `0x${string}`,
          ]),
        ),
      ).toString();
      if (subject === subjectId) return { rfqId, winner: bidder };
    }
    return {};
  }
}
