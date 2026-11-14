import { createHash } from "node:crypto";
import {
  type ChangeTier,
  PRIVATE_POLICY,
  type PackFile,
  type TenderPolicy,
  buildManifest,
  checkDeadlineMove,
  earliestLawfulDeadline,
  manifestRoot,
} from "@sealedrfq/shared";
import type { PoolClient } from "pg";
import type { Hex } from "viem";
import { blobStore } from "./blobStore.js";
import { withTenant } from "./index.js";

/**
 * A tender's document pack: every version of every file, and none of them ever rewritten.
 *
 * A supplier prices a bid against one version of the pack, and the buyer has to be able to prove
 * afterwards which version that was. The proof is a hash over the effective set, so the superseded
 * bytes must stay reachable — replacing a document writes a new row pointing back at the old one.
 * Immutability is the feature here, not a restriction: an overwrite destroys the only evidence
 * that would settle a dispute about what was priced.
 *
 * Publication is what turns that collection into a pack: `publishPack` fixes the effective
 * documents, the deadline and the rubric as one hash, and from then on a bid cites that hash. It is
 * also the line the schema draws around deletion — an unpublished draft can be thrown away with its
 * request, a published one cannot (0022), because the root is a representation other organisations
 * have relied on.
 *
 * And publication is the line this file's write path draws. Before it the buyer edits a draft
 * freely. After it `issueAddendum` is the only route in: `addPackDocument` refuses a published
 * pack, so a document cannot enter the effective set without a numbered instrument minting the
 * version that covers it. That is the one mechanic every procurement regime surveyed agrees on — a
 * change travels as a single approved instrument, reaches every participant at once, and is what a
 * bidder acknowledges — and it is here as a refusal rather than as a convention, because the
 * failure it prevents is silent: a document a supplier can read that appears in no root is a pack
 * that differs from the pack the supplier commits to, with nothing anywhere recording the change.
 *
 * This is the published pack, so the bytes are stored content-addressed and unencrypted — the
 * opposite of `documents.ts`, where a supplier's confidential response is encrypted and the key is
 * random precisely so that holding the file does not grant the right to read it. A pack is meant
 * to be read; the authorisation still lives in the row's policy, so a content hash is an identity
 * and not a capability.
 */
export class PackError extends Error {}

/** A document as the manifest sees it, plus the row id a reader needs to fetch its bytes. */
export type EffectivePackDocument = PackFile & { id: string };

/**
 * Bare lowercase hex, no `0x` prefix — the form `createHash().digest("hex")` emits and the form
 * Postgres stores. The manifest hashes this string, so a prefixed or upper-cased variant produces
 * a different root for an unchanged pack: a provenance claim that quietly stops matching, with no
 * error anywhere. The column holds the same CHECK; this guard is here because a later migration
 * that loosens the column must not silently invalidate every root.
 */
const BARE_SHA256 = /^[0-9a-f]{64}$/;

/**
 * The other convention, and the reason both guards exist.
 *
 * `manifest_root` and `rubric_hash` cross into viem as `Hex`, so they are 0x-prefixed — the
 * opposite of `content_sha256` above. Mixing the two produces a root that does not match an
 * unchanged pack, silently. Accepted in either case and stored lowercased, because `buildManifest`
 * lowercases `rubricHash` before hashing: were a caller's upper-cased value stored as given, the
 * stored root would not be reproducible from the stored rubric hash.
 */
const PREFIXED_SHA256 = /^0x[0-9a-fA-F]{64}$/;

/** A uuid, so a malformed id asks about something that cannot exist rather than raising a cast error. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const KINDS: readonly PackFile["kind"][] = ["reference", "returnable", "process"];

/** Checked against rather than switched on, so a value from untyped JavaScript is refused too. */
const TIERS: readonly ChangeTier[] = ["clarification", "material", "fundamental"];

/**
 * One version of one file as a caller offers it.
 *
 * The same shape before and after publication, because it is the same act — the difference is
 * which function will accept it. Before publication `addPackDocument` takes it directly; after
 * publication only `issueAddendum` does, carrying it with the summary that says why it appeared.
 */
export type PackDocumentInput = {
  kind: PackFile["kind"];
  filename: string;
  bytes: Buffer;
  /** The row this replaces, which is how a revision is recorded. */
  supersedes?: string;
};

/**
 * Recorded at upload rather than sniffed at download.
 *
 * A pack document is served without decryption and, where the policy allows it, without an
 * account, so the response's media type is part of what was published. Anything unrecognised stays
 * `application/octet-stream`, which a browser downloads instead of rendering inline — the safe
 * default for a file a buyer uploaded and a stranger may open.
 */
const MEDIA_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  txt: "text/plain",
  zip: "application/zip",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  dwg: "image/vnd.dwg",
};

function mediaTypeFor(filename: string): string {
  const dot = filename.lastIndexOf(".");
  const ext = dot > 0 ? filename.slice(dot + 1).toLowerCase() : "";
  return MEDIA_TYPES[ext] ?? "application/octet-stream";
}

/**
 * Add one version of one file to a tender's *unpublished* pack.
 *
 * `supersedes` names the row this replaces, which is how a revision is recorded: the old row keeps
 * its bytes and leaves the effective set, and a bid that cited it stays checkable. Writing is the
 * owning organisation's alone — an invited supplier reads the pack and never writes to it — and
 * the policy decides that, not this function.
 *
 * Once the pack is published this refuses, and `issueAddendum` is the only way in. The refusal is
 * the sole-instrument rule itself: a document added here after publication would be in the set a
 * supplier reads and in no manifest root, so nothing would record that the pack had changed and a
 * bid would commit to a pack that is not the one on offer. Note what enforces it — this check, on
 * the same connection and transaction as the write. The table's INSERT policy has no publication
 * term, so the guarantee is this function's and not the schema's; the invariant is about two tables
 * at once and no constraint can see it.
 */
export async function addPackDocument(
  userId: string,
  orgId: string,
  input: PackDocumentInput & { requestId: string },
): Promise<{ id: string; contentSha256: string }> {
  if (!UUID.test(input.requestId)) throw new PackError("that is not a request id");
  assertDocumentInput(input);

  return withTenant(userId, orgId, async (q) => {
    try {
      /*
       * Authorise before writing anything to the blob store.
       *
       * The insert's policy would refuse an unowned request anyway, but by then the bytes are on
       * disk, and they cannot be cleaned up safely: the key is a content address, so the same blob
       * legitimately backs every row with those bytes — a file attached to two tenders is stored
       * once — and deleting on a failed insert could pull the bytes out from under a live row in
       * another pack. Leaving them instead let any session with a request id persist arbitrary,
       * unbounded bytes for a tender it has nothing to do with. Checking first removes the choice.
       *
       * `app.owns_request` is the same term the write policy uses, so the check and the policy
       * cannot disagree about who may write here.
       */
      const { rows: owner } = await q.query<{ owns: boolean }>(
        "SELECT app.owns_request($1) AS owns",
        [input.requestId],
      );
      if (!owner[0]?.owns) {
        throw new PackError("no such request, or it is not yours to add documents to");
      }

      // Ownership first, then the lock, then the state: a session that does not own the tender
      // learns nothing about whether it is published, and never takes a lock on somebody's row.
      await lockPack(q, input.requestId);
      if ((await newestVersion(q, input.requestId)) !== null) {
        throw new PackError(
          "this pack is published, so a change to it is an addendum: add this document through issueAddendum",
        );
      }

      return await writePackDocument(q, orgId, input.requestId, input);
    } catch (e) {
      if (e instanceof PackError) throw e;
      throw asPackError(e);
    }
  });
}

/** Shared by both write paths, so a document added on an addendum is validated identically. */
function assertDocumentInput(input: PackDocumentInput): void {
  if (input.supersedes !== undefined && !UUID.test(input.supersedes)) {
    throw new PackError("that is not a pack document id");
  }
  if (!KINDS.includes(input.kind)) {
    throw new PackError(`a pack document is ${KINDS.join(", ")}, not "${input.kind}"`);
  }
  assertPlainFilename(input.filename);
}

/**
 * Store the bytes and record the row, on a connection that has already authorised the write.
 *
 * Bytes second, row third, and nothing is deleted if the row does not land. Past the ownership
 * check the remaining ways to fail are a bad `supersedes` or a refused CHECK, and those leave an
 * unreferenced blob that is collectable later. A row whose bytes are missing is a pack document
 * that 404s, which is the failure this whole table exists to prevent, so the ordering errs that way
 * deliberately.
 */
async function writePackDocument(
  q: PoolClient,
  orgId: string,
  requestId: string,
  input: PackDocumentInput,
): Promise<{ id: string; contentSha256: string }> {
  const contentSha256 = createHash("sha256").update(input.bytes).digest("hex");
  await blobStore().put(contentSha256, input.bytes);

  const { rows } = await q.query<{ id: string }>(
    `INSERT INTO pack_documents
       (request_id, org_id, kind, filename, content_sha256, byte_size, media_type, supersedes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [
      requestId,
      orgId,
      input.kind,
      input.filename,
      contentSha256,
      input.bytes.byteLength,
      mediaTypeFor(input.filename),
      input.supersedes ?? null,
    ],
  );
  const row = rows[0];
  if (!row) throw new PackError("could not record the pack document");
  return { id: row.id, contentSha256 };
}

/**
 * Serialise every write to one tender's pack on the tender's own row.
 *
 * The sole-instrument rule is a claim about two tables at once — every effective document is
 * covered by the newest root — and READ COMMITTED alone does not keep it. Two transactions can each
 * read the other's precondition before either commits: `addPackDocument` sees "not published" while
 * `publishPack` is in flight, and its document lands outside every root with nothing recording it.
 * One row lock, taken by all three writers before they read anything they act on, removes the
 * interleaving; taking the same lock first everywhere is also why they cannot deadlock against each
 * other.
 *
 * It is held across a blob write, and that cost is accepted: what queues behind it is one
 * organisation's own uploads to one of its own tenders, and the alternative is a rule that holds
 * only when nobody is in a hurry. Callers lock after `app.owns_request` passes, so this never takes
 * a lock on a row the session does not own — `requests_owner_write` would refuse the lock anyway,
 * and an invited supplier would get a privilege error where it should get a plain refusal.
 */
async function lockPack(q: PoolClient, requestId: string): Promise<void> {
  await q.query("SELECT 1 FROM requests WHERE id = $1 FOR UPDATE", [requestId]);
}

/** What a published version carries forward, or null when the pack has never been published. */
type NewestVersion = { ordinal: number; deadline_at: Date; rubric_hash: string };

/**
 * The newest published version of a pack, or null when there is none.
 *
 * One query for two questions that must not drift: "may this pack still be written to directly?"
 * and "what does an addendum carry forward?". A row in `pack_versions` exists only because somebody
 * published, so "has a version" *is* "is published" — the same discriminator 0022 draws deletion
 * around, and no flag to keep in step with anything.
 */
async function newestVersion(q: PoolClient, requestId: string): Promise<NewestVersion | null> {
  const { rows } = await q.query<NewestVersion>(
    `SELECT ordinal, deadline_at, rubric_hash
       FROM pack_versions
      WHERE request_id = $1
      ORDER BY ordinal DESC
      LIMIT 1`,
    [requestId],
  );
  return rows[0] ?? null;
}

/**
 * Has this tender been published to a chain, so that its bidding deadline is already immutable?
 *
 * One `chain_tenders` row is enough and the registry does not matter: every registry this
 * application publishes to takes `bidDeadline` once, at creation (`RFQRegistry.sol` sets it in
 * `create` and nothing anywhere sets it again), and a tender published to two of them has two
 * immutable deadlines rather than none.
 *
 * Read on the transaction's own connection, inside `lockPack`'s hold, so the answer is the one this
 * amendment is committing against. It is still not a mutual exclusion: `recordChainTender` takes no
 * pack lock, so a publication committing between this read and this transaction's commit would
 * leave an extension in the pack that the chain never saw. That race is the same one
 * `recordPublishedRfqAction`'s stale-commitment report already exists for — the window is the
 * length of one transaction, both ends are the buyer's own organisation, and closing it would mean
 * taking a lock in `recordChainTender` against a table it has no other business with. Named here so
 * the next reader does not have to rediscover it.
 *
 * The policy admits this read to the owning organisation and to an invited one (0018); the caller
 * has already been proved the owner by `app.owns_request` above, so a row that exists is a row this
 * session can see. A row it could not see would read as "not on chain", which is the permissive
 * direction — which is why the check is here, where ownership has already been established, and not
 * in a context where it could be asked by anybody.
 */
async function publishedOnChain(q: PoolClient, requestId: string): Promise<boolean> {
  const { rows } = await q.query<{ on_chain: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM chain_tenders t WHERE t.request_id = $1) AS on_chain",
    [requestId],
  );
  return rows[0]?.on_chain === true;
}

/**
 * Why an addendum may not move the deadline of a tender that is already on chain.
 *
 * THE UNCOMFORTABLE REFUSAL ON THIS BRANCH, so the reasoning is here and not in a commit message.
 *
 * Extending a closing date is an ordinary procurement act, and the spec names it twice — "A
 * deadline extension is itself a change and travels as an addendum", and the `material` tier's
 * whole definition is "extension required; mints a new pack version". This refuses one case of it,
 * and only one.
 *
 * The case is this. `pack_versions.deadline_at` is hashed into the manifest root and is the date a
 * supplier is shown as "Bidding closes". `RfqCreateParams.bidDeadline` is what actually ends
 * `Phase.Bidding`, and `SealedBid.commitBid` requires that phase — so after the on-chain deadline,
 * a bid is refused by the contract whatever this pack says. The registry takes `bidDeadline` once,
 * at creation; there is no instrument on chain that moves it. So an addendum extending the pack's
 * deadline on a tender that is already published would mint a version, hash a new root, publish a
 * new closing date to every supplier, notify the downloaders — and every one of those statements
 * would be false, because the contract holding the money would still refuse a bid at the old
 * instant. A supplier who relied on it would pay a deposit to discover it.
 *
 * That is the same false statement the pack/chain deadline split produced before `bidDeadline` was
 * derived from the pack; it merely arrives later, by addendum, with the pack's own authority behind
 * it. Refusing keeps "the document is the legal object" true, at the cost of a real capability.
 *
 * WHAT IS STILL ALLOWED, because the refusal is narrow: an addendum on an on-chain tender may still
 * carry documents and may still move the rubric. Only a deadline move is refused, and only once a
 * `chain_tenders` row exists. A pack that is published *here* and not on chain can still be
 * extended by an addendum in the ordinary way — nothing is committed yet, the publish flow reads
 * the current version when the buyer finally signs, and the extension is what reaches the chain.
 *
 * WHAT THE REFUSAL MAY NOT DO IS NAME A BUTTON. The first version of this sentence ended "cancel
 * this tender and reissue it, which is the instrument a fundamental change already takes" — which
 * sounds like a control and is not one, three times over:
 *
 *   `cancelRFQ` exists in `RFQRegistry.sol` and **has no caller in `apps/web`**; the only
 *   occurrences in this repository are bundled ABIs. A buyer who reads "cancel this tender" will
 *   look for it and find nothing.
 *
 *   `cancelRFQ` reverts with `CannotCancel()` unless `status == Open && commitCount == 0`. So in
 *   the case a buyer most wants to extend — a tender that already has bidders — the named
 *   instrument does not exist **on chain** either, and the sentence would still assert one.
 *
 *   "Reissue it" cannot be done on this request. `publishedOnRegistry` withholds the publish
 *   control permanently once a link is recorded, and `chain_tenders` has no status column and no
 *   DELETE grant, so replacing the tender means a *new request with its own pack*, its own root
 *   and its own address, while this one's pack and recorded link stay exactly as they are. And
 *   because the freeze above keys on a `chain_tenders` row existing rather than on the tender's
 *   on-chain phase, cancelling on the registry does **not** reopen this pack's deadline.
 *
 * So the sentence states the limitation instead: the date is final, the rest of the instrument
 * still works, replacing the tender is work outside this product in two steps neither of which has
 * a control here, and after the first committed bid even that is closed. A buyer needs to know they
 * must act outside the product, and when even that is shut. `docs/production-caveats.md` §4.6 is
 * the long form and this sentence must not say more than it does.
 */
export const ON_CHAIN_DEADLINE_FIXED =
  "this tender is published on chain, where the bidding deadline is fixed when the tender is created and nothing afterwards changes it, so an addendum moving it would publish a closing date the contract will not honour — a bid arriving after the on-chain deadline is refused whatever this pack says. This tender's closing date is therefore final: no control in this application and no call on the registry can move it. The rest of the instrument is unaffected — documents and the rubric still travel as an addendum, as normal. Replacing the tender is work outside this product and it is two separate steps: cancelling this tender directly against the registry from the buyer's own wallet, and raising a new request with its own pack, its own root and its own address, because this request keeps the pack and the recorded link it has. There is no control here for either step, and the registry refuses a cancellation once any bid has been committed — past the first bid the closing date cannot be changed by anyone, by any route.";

/**
 * The documents a bid would be priced against: every row for this request that nothing supersedes.
 *
 * Note what the WHERE clause does not say. There is no `org_id = $2`, because entitlement is the
 * policy's job — `org_id = app.active_org() OR app.invited_to_request(request_id)` — and a query
 * that second-guesses it in either direction either hides the pack from the supplier who was
 * invited to bid or shows it to an organisation that was not. An uninvited organisation gets an
 * empty list, the same answer as for a tender that does not exist.
 *
 * The `NOT EXISTS` runs under the same policy as the outer query, which is safe only because both
 * rows of a supersedes pair belong to the same request and are therefore visible to exactly the
 * same sessions — the composite foreign key in 0021 is what makes that true. Were a successor ever
 * invisible to a reader who can see its predecessor, that reader would be served a withdrawn
 * document as current.
 *
 * No join on `organizations` here or in `packDocumentBytes`. If a later caller needs the buyer's
 * name it must be a LEFT JOIN: 0020 records two inner joins that deleted a supplier's inbox and a
 * buyer's bid list, because an invisible organisation row removes the row that references it.
 */
export async function effectivePackDocuments(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<EffectivePackDocument[]> {
  if (!UUID.test(requestId)) return [];
  return withTenant(userId, orgId, (q) => effectiveDocumentsOf(q, requestId));
}

/**
 * The effective set inside a transaction somebody else opened.
 *
 * It was exported for `publicPack.ts`, whose sessionless reader of this set 0031 removed when the
 * documents moved behind registration, and the shape is kept because the reason for it did not
 * change: publication hashes this set, so two statements that could drift would leave the root
 * committing to a set that is not the one somebody is shown. `publishPack` and `issueAddendum` hash
 * what `selectEffective` returns and `effectivePackDocuments` shows what it returns, which is the
 * only arrangement in which they cannot disagree. The transaction is the caller's because a caller
 * mid-publication is already inside one holding a lock.
 */
export async function effectiveDocumentsOf(
  q: PoolClient,
  requestId: string,
): Promise<EffectivePackDocument[]> {
  return (await selectEffective(q, requestId)).map(toEffective);
}

/**
 * One statement for "effective", shared by the reader above and by publication below.
 *
 * Publication hashes this set and a supplier reads it; if the two queries could drift, the root
 * would commit to a set that is not the one anybody is shown, and nothing would report it. The
 * ordering is part of the contract only in that it is deterministic — `buildManifest` re-sorts by
 * content hash and filename, so the root does not depend on it.
 */
const EFFECTIVE_DOCUMENTS_SQL = `SELECT d.id, d.filename, d.content_sha256, d.kind
     FROM pack_documents d
    WHERE d.request_id = $1
      AND NOT EXISTS (SELECT 1 FROM pack_documents s WHERE s.supersedes = d.id)
    ORDER BY d.created_at, d.id`;

type EffectiveRow = {
  id: string;
  filename: string;
  content_sha256: string;
  kind: PackFile["kind"];
};

async function selectEffective(q: PoolClient, requestId: string): Promise<EffectiveRow[]> {
  const { rows } = await q.query<EffectiveRow>(EFFECTIVE_DOCUMENTS_SQL, [requestId]);
  return rows;
}

const toEffective = (r: EffectiveRow): EffectivePackDocument => ({
  id: r.id,
  filename: r.filename,
  contentSha256: assertBareSha256(r.content_sha256),
  kind: r.kind,
});

/**
 * The bytes of one pack document, including one that has been superseded.
 *
 * Serving a replaced version is the point: "which version did this bid answer?" is answerable only
 * while the old bytes are still there. Entitlement is the row's policy, so a document id is not a
 * capability and guessing one gains nothing.
 *
 * `mediaType` IS RETURNED, AND 0031 IS WHY. The download route must send the type that was
 * *published* and must never sniff one — `addPackDocument` records it at upload for exactly that
 * reason, and an unrecognised extension is already stored as `application/octet-stream`. Until 0031
 * that route read through `publicPack.ts`'s sessionless sibling, which returned it; `publicPack.ts`
 * said of this function that it "does not return it, because no signed-in caller needed it yet", and
 * moving the documents behind registration makes the signed-in caller the only caller there is. So
 * the field moved here with its one consumer rather than the consumer losing it.
 *
 * A DOCUMENT ID ALONE, AND NOT THE (REQUEST, DOCUMENT) PAIR. The sessionless sibling took both and
 * checked them against `pack_documents_id_request`, because serving tender A's document under
 * tender B's url would have logged a download against B. That rule did not move into this signature
 * and it did not disappear: `recordDownload` writes `(request_id, pack_document_id)` and
 * `pack_downloads_document_same_request` is a composite foreign key over the pair, so a mismatch is
 * refused *by the log write* — which the route performs before it serves the bytes, and which it
 * maps to the same refusal as a document that does not exist. The route's read-then-log-then-serve
 * order is therefore load-bearing for the pairing as well as for entitlement, and its comment says
 * so.
 */
export async function packDocumentBytes(
  userId: string,
  orgId: string,
  documentId: string,
): Promise<{ filename: string; mediaType: string; bytes: Buffer }> {
  if (!UUID.test(documentId)) throw new PackError("no such pack document");
  const row = await withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<{
      filename: string;
      media_type: string;
      content_sha256: string;
    }>("SELECT filename, media_type, content_sha256 FROM pack_documents WHERE id = $1", [
      documentId,
    ]);
    return rows[0] ?? null;
  });
  if (!row) throw new PackError("no such pack document, or it is not yours to read");
  return {
    filename: row.filename,
    mediaType: row.media_type,
    bytes: await readVerifiedBytes(row.content_sha256),
  };
}

/**
 * The bytes behind one content hash, verified against it.
 *
 * It was exported for `publicPack.ts`'s sessionless download, which 0031 removed; `packDocumentBytes`
 * above is now its only caller, and it stays a function of its own because both halves of it are
 * claims about evidence and neither is optional. A missing file is a *storage* fault and not a permission answer, so it does not say
 * "not found" — the row is the thing that says the document exists. And the key is the hash, so
 * the store verifies itself at the cost of one pass over the bytes: a pack document is evidence
 * about what a supplier was asked to price, and handing back altered bytes under a hash that a
 * manifest root commits to would make that evidence a lie. A second copy of this anywhere is a
 * second chance to lose the second half, which is the half nothing else would notice.
 */
export async function readVerifiedBytes(contentSha256: string): Promise<Buffer> {
  const key = assertBareSha256(contentSha256);
  let bytes: Buffer;
  try {
    bytes = await blobStore().get(key);
  } catch {
    throw new PackError("the stored file for that pack document could not be read");
  }
  if (createHash("sha256").update(bytes).digest("hex") !== key) {
    throw new PackError("the stored file did not match its content hash and was not returned");
  }
  return bytes;
}

/**
 * Publish the pack: fix the documents, the deadline and the rubric as one thing with one identity.
 *
 * Before this there is nothing for a supplier to bid against. After it there is a root, and the
 * root is what a bid cites — so everything downstream ("is this the version you priced?", an
 * addendum, an award) compares against the value minted here. That is why the three live in one
 * hash rather than three columns a reader has to reconcile: a pack with the same files and a
 * different closing date, or the same files scored by a different rubric, is a different thing to
 * bid on, and UK procurement practice counts the award criteria among the terms for the same
 * reason.
 *
 * `ordinal` is 1 and the return type says so. Publication happens once; the second version of a
 * pack comes from an addendum, which is a recorded change with a reason, not a re-publish. The
 * UNIQUE on (request_id, ordinal) is what enforces that, so two concurrent publications cannot
 * both mint an ordinal 1 and orphan each other's root.
 *
 * `policy` is the timing regime, defaulting to `private`, which declares no minimum. The check is
 * a no-op today and it is deliberately here anyway: it is the single place a regulated regime
 * becomes real, and a hook added later next to code nobody reads is a hook that is forgotten. The
 * dispatch instant passed to it is `new Date()` — publication *is* the dispatch — which is also
 * why `earliestLawfulDeadline` throwing on a bad instant is correct and unreachable from here.
 *
 * What one transaction and one lock buy. Reading the effective set and inserting the version
 * together means the root cannot be built over a set that was rolled back, and a failed
 * publication leaves no version row. `lockPack` adds the part a transaction alone does not give:
 * without it a concurrent `addPackDocument` could read "not published" a moment before this insert
 * commits and leave its document outside every root. From here on the effective set changes only
 * through `issueAddendum`, which mints the covering version in the same transaction.
 */
export async function publishPack(
  userId: string,
  orgId: string,
  input: { requestId: string; deadlineAt: Date; rubricHash: Hex },
  policy: TenderPolicy = PRIVATE_POLICY,
): Promise<{ ordinal: 1; manifestRoot: Hex }> {
  if (!UUID.test(input.requestId)) throw new PackError("that is not a request id");
  /*
   * Refused, not thrown, and checked before anything compares it. A deadline arrives from a form,
   * so an unparseable one is somebody's typing rather than a caller bug — the opposite of the
   * dispatch instant below, which is why `earliestLawfulDeadline` is allowed to throw on that one.
   * Order matters more than the message: an Invalid Date compares false against every bound, so a
   * deadline checked before it is validated would read as lawful under every policy there will
   * ever be.
   */
  if (Number.isNaN(input.deadlineAt.getTime())) {
    throw new PackError("a tender's deadline must be a valid date");
  }
  if (!PREFIXED_SHA256.test(input.rubricHash)) {
    throw new PackError("a rubric hash is 0x followed by 64 hex characters");
  }
  const rubricHash = input.rubricHash.toLowerCase() as Hex;

  const floor = earliestLawfulDeadline(policy, new Date());
  if (floor !== null && input.deadlineAt.getTime() < floor.getTime()) {
    throw new PackError(
      `the ${policy.id} regime requires at least ${policy.minTenderDays} days to bid, so the earliest lawful deadline is ${floor.toISOString()}`,
    );
  }

  return withTenant(userId, orgId, async (q) => {
    try {
      /*
       * Ownership on the same connection as the write and before it, the shape `addPackDocument`
       * uses: the insert's policy would refuse an unowned request anyway, but a refused policy and
       * a tender that does not exist are indistinguishable to the caller, and 42501 carries no
       * sentence anyone can act on. `app.owns_request` is the same term the policy evaluates, so
       * the check and the policy cannot disagree about who may publish.
       */
      const { rows: owner } = await q.query<{ owns: boolean }>(
        "SELECT app.owns_request($1) AS owns",
        [input.requestId],
      );
      if (!owner[0]?.owns) {
        throw new PackError("no such request, or it is not yours to publish");
      }

      await lockPack(q, input.requestId);

      const files = (await selectEffective(q, input.requestId)).map(toEffective);
      if (files.length === 0) {
        // The pack is the legal object. An empty one is a tender nobody can bid against, and its
        // root would be a commitment to no documents — which a later addendum could quietly fill
        // in, making "you priced the published pack" mean nothing.
        throw new PackError("a pack with no documents cannot be published");
      }

      /*
       * ISO 8601 in UTC, which is what `Date.prototype.toISOString` emits and what a reader gets
       * back from `deadline_at` through pg. The root has to be recomputable from the stored row
       * years later — that is the entire point of storing the parts next to the hash — so the
       * string that goes into the hash must be a function of the instant alone, with no local
       * offset in it.
       */
      const manifest = buildManifest({
        requestId: input.requestId,
        ordinal: 1,
        deadlineAt: input.deadlineAt.toISOString(),
        rubricHash,
        files: files.map((f) => ({
          filename: f.filename,
          contentSha256: f.contentSha256,
          kind: f.kind,
        })),
      });
      const root = manifestRoot(manifest);

      const { rows } = await q.query<{ ordinal: number }>(
        `INSERT INTO pack_versions
           (request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash, addendum_id)
         VALUES ($1, $2, 1, $3, $4, $5, NULL)
         RETURNING ordinal`,
        [input.requestId, orgId, root, input.deadlineAt.toISOString(), rubricHash],
      );
      if (!rows[0]) throw new PackError("could not record the pack version");
      return { ordinal: 1 as const, manifestRoot: root };
    } catch (e) {
      if (e instanceof PackError) throw e;
      throw asPublishError(e);
    }
  });
}

/**
 * Change a published pack, which is the only way a published pack changes.
 *
 * One numbered instrument does everything at once: it carries the documents, it may move the
 * deadline or the rubric, it says in prose what moved, and it mints the version whose root covers
 * the result. Nothing here is optional decoration — a bidder's defence is "I priced the pack as
 * amended by addenda 1 to 3", so the number, the summary and the root have to be one record, made
 * in one transaction, or that sentence has no referent.
 *
 * `tier` is an input and never a column. Only `material` reaches the table: a `clarification`
 * restates what the pack already said, so bids priced against the current root stay valid and
 * minting a version would invalidate them for nothing; a `fundamental` change would have drawn a
 * different field of bidders, which is a new tender rather than an amendment, so it is refused with
 * a statement of what replacing a tender actually takes. The system cannot judge which of the three a change is, so
 * the buyer declares it — and declaring the one that is not an addendum must not quietly do the
 * addendum anyway. Every stored row is therefore material by construction, which is why there is no
 * tier column to contradict.
 *
 * The deadline is delegated to `checkDeadlineMove` rather than compared here. It refuses an earlier
 * deadline unconditionally, not by consulting the policy, and it refuses the same instant as well;
 * a second implementation of that rule in this file is a second place for it to be got wrong.
 *
 * And then one refusal that is *not* the policy's, because it is not a timing rule at all: a
 * deadline move is refused outright once this tender has been published to a chain, where
 * `bidDeadline` is immutable. `ON_CHAIN_DEADLINE_FIXED` above carries the whole argument, including
 * what stays allowed and why this lives here rather than in `tenderPolicy.ts` or in a server
 * action. The short form: an extension the contract will not honour is a false statement to every
 * supplier, published with the pack's own authority.
 *
 * What is carried forward and why it is carried rather than defaulted: a version stores the
 * deadline and rubric *as of* that version, so an addendum that changes only the documents must
 * repeat the previous two values. Left null or taken from a caller's absent field, the new version
 * would be a published commitment to terms nobody set, and the root would not be recomputable from
 * the row.
 */
export async function issueAddendum(
  userId: string,
  orgId: string,
  input: {
    requestId: string;
    summary: string;
    tier: ChangeTier;
    deadlineAt?: Date;
    rubricHash?: Hex;
    documents?: PackDocumentInput[];
  },
  policy: TenderPolicy = PRIVATE_POLICY,
): Promise<{ number: number; ordinal: number; manifestRoot: Hex }> {
  if (!UUID.test(input.requestId)) throw new PackError("that is not a request id");

  // Tier first: it decides whether an addendum is the right instrument at all, so the other two
  // are refusals rather than variants of this call. Checked against the list and not switched on,
  // so a value arriving from untyped JavaScript is refused rather than treated as material.
  if (!TIERS.includes(input.tier)) {
    throw new PackError(`a change is ${TIERS.join(", ")}, not "${input.tier}"`);
  }
  /*
   * M6, and the same wording defect `ON_CHAIN_DEADLINE_FIXED` carries the long argument about: this
   * refusal used to end "cancel this one and reissue it rather than amending it", which names an
   * instrument the product does not have. `setStatusAction` offers `open` and `closed` only;
   * `cancelRFQ` has no caller in `apps/web`; and the registry refuses it once a bid is committed.
   * The tier's own wording in `AddendumControls` had it too and is corrected with this.
   *
   * Written conditionally for a tender that reached a chain, because the refusal fires for a pack
   * that never did — where there is nothing on the registry to cancel and the buyer simply closes
   * the request and raises another.
   */
  if (input.tier === "fundamental") {
    throw new PackError(
      "a fundamental change would have drawn a different field of bidders, so it is a new tender rather than an amendment and no addendum will carry it. Replacing a tender is work outside this product: there is no cancel and no reissue control here, a tender that reached a chain has to be cancelled against the registry from the buyer's own wallet — which the contract refuses once any bid has been committed — and either way the replacement is a new request with its own pack, because this one keeps the pack and the recorded link it has",
    );
  }
  if (input.tier === "clarification") {
    throw new PackError(
      "a clarification restates what the pack already says, so it mints no version and issues no addendum",
    );
  }

  const summary = input.summary.trim();
  if (summary.length < 1 || summary.length > 4000) {
    throw new PackError(
      "an addendum needs a summary of what changed, because the summary is what tells a bidder what moved",
    );
  }

  if (input.rubricHash !== undefined && !PREFIXED_SHA256.test(input.rubricHash)) {
    throw new PackError("a rubric hash is 0x followed by 64 hex characters");
  }
  // Lowercased before it is compared with the previous value as well as before it is stored:
  // `buildManifest` lowercases it, so a stored upper-cased variant would leave a root that cannot
  // be reproduced from the row it sits in.
  const offeredRubric = input.rubricHash?.toLowerCase() as Hex | undefined;

  const documents = input.documents ?? [];
  for (const document of documents) assertDocumentInput(document);

  return withTenant(userId, orgId, async (q) => {
    try {
      // The same term the write policies evaluate, so the check and the policies cannot disagree
      // about who may amend. A refused policy alone would say only 42501.
      const { rows: owner } = await q.query<{ owns: boolean }>(
        "SELECT app.owns_request($1) AS owns",
        [input.requestId],
      );
      if (!owner[0]?.owns) {
        throw new PackError("no such request, or it is not yours to amend");
      }

      await lockPack(q, input.requestId);

      const previous = await newestVersion(q, input.requestId);
      if (previous === null) {
        // Nothing has been published, so nobody has relied on anything and there is no instrument
        // to issue: the buyer edits its draft through `addPackDocument` and publishes once.
        throw new PackError(
          "this pack is not published, so there is nothing for an addendum to amend",
        );
      }

      let deadlineAt = previous.deadline_at;
      if (input.deadlineAt !== undefined) {
        const move = checkDeadlineMove(policy, previous.deadline_at, input.deadlineAt);
        if (!move.ok) throw new PackError(move.reason);
        /*
         * The policy's answer first and the chain's second, and that order is the message rather
         * than an accident. `checkDeadlineMove` refuses an invalid date, the same instant and an
         * earlier one — none of which is an extension — so answering those with "the on-chain
         * deadline cannot be extended" would be replying to a question nobody asked. What reaches
         * the line below is a real extension, which is precisely the act the chain cannot follow.
         */
        if (await publishedOnChain(q, input.requestId)) {
          throw new PackError(ON_CHAIN_DEADLINE_FIXED);
        }
        deadlineAt = input.deadlineAt;
      }

      const previousRubric = assertPrefixedSha256(previous.rubric_hash);
      const rubricHash = offeredRubric ?? previousRubric;

      /*
       * An addendum that moves nothing is refused, because every stored row is material by
       * construction and this would be the exception that proves otherwise. It would still mint a
       * version — a new root over an unchanged pack — and every bid priced against the old root
       * would read as stale with nothing a buyer could point at as the change. The deadline needs
       * no comparison here: `checkDeadlineMove` has already refused the same instant.
       */
      if (
        documents.length === 0 &&
        input.deadlineAt === undefined &&
        rubricHash === previousRubric
      ) {
        throw new PackError(
          "an addendum records a change, and this one changes nothing: no document, deadline or rubric moved",
        );
      }

      // Documents before the addendum row, because the root is over the set they produce. Both are
      // in this transaction, so a refused filename leaves neither the bytes referenced nor a
      // number consumed.
      for (const document of documents) {
        await writePackDocument(q, orgId, input.requestId, document);
      }

      /*
       * The number is computed and inserted in one statement, from the rows this session can see —
       * which, for the owning organisation, is all of them. Consecutive from 1 because it is what a
       * bidder acknowledges, so a gap would be an instrument nobody was sent. `coalesce(max, 0) + 1`
       * can be read concurrently by two sessions, and `addenda_number_once` is what makes that a
       * refusal rather than two addenda sharing a number; `lockPack` means it should not arise.
       */
      const { rows: issued } = await q.query<{ id: string; number: number }>(
        `INSERT INTO addenda (request_id, org_id, number, summary, issued_by)
         SELECT $1, $2, coalesce(max(a.number), 0) + 1, $3, $4
           FROM addenda a
          WHERE a.request_id = $1
         RETURNING id, number`,
        [input.requestId, orgId, summary, userId],
      );
      const addendum = issued[0];
      if (!addendum) throw new PackError("could not record the addendum");

      /*
       * The ordinal is in the hash, so it is the new one. A version that hashed its predecessor's
       * ordinal would produce the predecessor's root whenever an addendum changed only the
       * documents' order of discovery — two versions claiming one identity, and `matchManifest`
       * unable to say which one a bid answered.
       */
      const ordinal = previous.ordinal + 1;
      const files = (await selectEffective(q, input.requestId)).map(toEffective);
      const root = manifestRoot(
        buildManifest({
          requestId: input.requestId,
          ordinal,
          deadlineAt: deadlineAt.toISOString(),
          rubricHash,
          files: files.map((f) => ({
            filename: f.filename,
            contentSha256: f.contentSha256,
            kind: f.kind,
          })),
        }),
      );

      // `addendum_id` goes in with the row rather than being stamped afterwards: 0023's CHECK
      // refuses a version past the first that names no addendum, and a CHECK is immediate, so
      // there is no moment at which an unexplained version exists.
      const { rows } = await q.query<{ ordinal: number }>(
        `INSERT INTO pack_versions
           (request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash, addendum_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING ordinal`,
        [input.requestId, orgId, ordinal, root, deadlineAt.toISOString(), rubricHash, addendum.id],
      );
      if (!rows[0]) throw new PackError("could not record the pack version");
      return { number: addendum.number, ordinal, manifestRoot: root };
    } catch (e) {
      if (e instanceof PackError) throw e;
      throw asAddendumError(e);
    }
  });
}

/**
 * Every published version of a tender's pack, oldest first.
 *
 * This is the list `matchManifest` takes: a supplier presents a root, and the answer is current,
 * stale or unknown. Ordinals are returned rather than assumed from position, because that function
 * decides "current" by the highest ordinal and not by the last element.
 *
 * No `org_id` in the WHERE clause and no join to `organizations`, for the reasons
 * `effectivePackDocuments` records: entitlement is the policy's, and an inner join against an
 * organisation a session cannot see deletes the row that referenced it (0020).
 */
export async function packVersions(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<PackVersion[]> {
  if (!UUID.test(requestId)) return [];
  return withTenant(userId, orgId, async (q) => selectVersions(q, requestId));
}

/** One published version as a reader sees it: the root, and the two terms it is a root over. */
export type PackVersion = {
  ordinal: number;
  manifestRoot: Hex;
  deadlineAt: Date;
  rubricHash: Hex;
  publishedAt: Date;
};

/**
 * One statement for the version list, shared with the sessionless reader in `publicPack.ts`.
 *
 * Shared because this is the list `matchManifest` takes, and a supplier presenting a root to the
 * public page and to a signed-in page must be told the same thing by both — "current", "stale" or
 * "unknown" differing between two pages over the same tender would make the word meaningless. The
 * hash guards travel with it for the reason `assertPrefixedSha256` states: a root handed back
 * upper-cased or unprefixed compares unequal to a correctly-cased one, and the answer would be
 * "unknown" — the word for a forged root — about a pack the buyer really did publish.
 */
export async function selectVersions(q: PoolClient, requestId: string): Promise<PackVersion[]> {
  const { rows } = await q.query<{
    ordinal: number;
    manifest_root: string;
    deadline_at: Date;
    rubric_hash: string;
    published_at: Date;
  }>(
    `SELECT ordinal, manifest_root, deadline_at, rubric_hash, published_at
       FROM pack_versions
      WHERE request_id = $1
      ORDER BY ordinal`,
    [requestId],
  );
  return rows.map((r) => ({
    ordinal: r.ordinal,
    manifestRoot: assertPrefixedSha256(r.manifest_root),
    deadlineAt: r.deadline_at,
    rubricHash: assertPrefixedSha256(r.rubric_hash),
    publishedAt: r.published_at,
  }));
}

/** One numbered instrument as a reader sees it. The issuer is not a field, by 0026. */
export type Addendum = { number: number; summary: string; issuedAt: Date };

/**
 * The numbered instruments that have changed this tender since it was published, oldest first.
 *
 * Nothing in this package read `addenda` before this function existed, which is why it does now:
 * `packVersions` returns ordinals, roots, deadlines and publication times, and **not the summary**
 * — and the summary is the only part of an addendum that tells a bidder what moved. An addendum
 * history drawn from the version list alone can say "the pack changed three times" and never what
 * changed, which is the one thing the instrument exists to say. The buyer's pack page has shipped
 * such a history with no data source behind it; this is that source, and the public page reads the
 * same rows through `publicAddenda`.
 *
 * The buyer and the invited bidders, by `addenda_owner_or_invited` — and, since 0026, anybody at
 * all for an openly-advertised published tender. No `org_id` in the WHERE clause and no join to
 * `organizations`, for the reasons `effectivePackDocuments` records: entitlement belongs to the
 * policy, and an inner join against an organisation row a session cannot see deletes the row that
 * referenced it (0020).
 *
 * `issued_by` is not returned, and the reason is not shyness about the column list: 0026 withdraws
 * SELECT on it from this role, so a query here that named it would fail closed with a 42501. The
 * argument is in that migration. The short form: it is the natural person who signed the change,
 * the public term on this table cannot admit a row column by column, and between the whole role
 * losing the column and a stranger gaining it, 0026 takes the first. Nothing displayed the issuer
 * before, so nothing loses a feature here.
 */
export async function addendaFor(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<Addendum[]> {
  // A list, so an unreadable or malformed tender is an empty history rather than a refusal: a
  // reader cannot tell "no such tender" from "nothing has been amended", which is the answer an
  // uninvited organisation should get for both.
  if (typeof requestId !== "string" || !UUID.test(requestId)) return [];
  const rows = await withTenant(userId, orgId, async (q) => selectAddenda(q, requestId));
  return rows;
}

/**
 * One statement for the addendum history, shared with the sessionless reader in `publicPack.ts`.
 *
 * Ordered by `number` and not by `issued_at`: the number is what a bidder acknowledges and what an
 * instrument is cited by, it is consecutive from 1 by construction (`issueAddendum` computes it
 * from `max(number) + 1` under `addenda_number_once`), and two addenda sharing a timestamp would
 * otherwise come back in whatever order the plan produced.
 */
export async function selectAddenda(q: PoolClient, requestId: string): Promise<Addendum[]> {
  const { rows } = await q.query<{ number: number; summary: string; issued_at: Date }>(
    `SELECT number, summary, issued_at
       FROM addenda
      WHERE request_id = $1
      ORDER BY number`,
    [requestId],
  );
  // `number` is an integer column, so `pg` hands back a JavaScript number; said here because the
  // `bigint` columns elsewhere in this schema come back as strings and the difference is silent.
  return rows.map((r) => ({ number: r.number, summary: r.summary, issuedAt: r.issued_at }));
}

/** Checked here as well as in the column, so a mistyped name is a sentence, not a constraint name. */
function assertPlainFilename(filename: string): void {
  if (filename.length < 1 || filename.length > 255) {
    throw new PackError("a filename is between 1 and 255 characters");
  }
  // The storage key is the hash, so this is never resolved against the file system — but it is what
  // a download sets in a Content-Disposition header, and a path there is somebody else's bug.
  if (filename.includes("/") || filename.includes("\\") || filename === "." || filename === "..") {
    throw new PackError("a filename is a name, not a path");
  }
}

function assertBareSha256(value: string): string {
  if (!BARE_SHA256.test(value)) {
    throw new PackError(
      `a pack document's content hash must be bare lowercase hex with no 0x prefix; found "${value}"`,
    );
  }
  return value;
}

/**
 * The same guard as `assertBareSha256`, for the other convention and in the reading direction.
 *
 * A root handed back upper-cased or unprefixed would fail to equal a supplier's correctly-cased
 * root under `matchManifest`'s comparison, and the answer would be "unknown" — the word for a
 * forged root — about a pack the buyer really did publish.
 */
function assertPrefixedSha256(value: string): Hex {
  if (!/^0x[0-9a-f]{64}$/.test(value)) {
    throw new PackError(
      `a pack version's hashes must be 0x-prefixed lowercase hex; found "${value}"`,
    );
  }
  return value as Hex;
}

/**
 * Publication's own error mapping. The codes are the same, the states are not: a unique violation
 * here is a second publication, not a document replaced twice, and `addPackDocument`'s sentence
 * would send the reader looking for a document that has nothing to do with it.
 */
function asPublishError(e: unknown): Error {
  const code = (e as { code?: string }).code;
  // 42501 insufficient_privilege, which a refused row-level security policy also raises. Reachable
  // only if the ownership check above and the write policy disagree, so it says the same thing.
  if (code === "42501") return new PackError("no such request, or it is not yours to publish");
  // 23505 unique_violation on (request_id, ordinal): the pack is already published. Two ordinal
  // 1s would leave two roots claiming to be the pack, and a bid citing either one unanswerable.
  if (code === "23505") {
    return new PackError("this pack is already published; a change after that is an addendum");
  }
  // 23514 check_violation: a column refused a value — a root or rubric hash in the wrong form, or
  // an ordinal/addendum combination the table forbids. A caller bug, not a state.
  if (code === "23514") return new PackError("that pack version is not storable as given");
  return e as Error;
}

/**
 * An addendum's error mapping, which is a third set of states behind the same SQLSTATEs.
 *
 * The 23505s are told apart by constraint name rather than guessed at, because two very different
 * things raise it here: a document on this addendum superseding one that something already
 * supersedes, and a concurrent addendum having taken the number or the ordinal. Reporting either as
 * the other sends the reader looking for a problem that is not there.
 */
function asAddendumError(e: unknown): Error {
  const code = (e as { code?: string }).code;
  // 42501 insufficient_privilege, which a refused row-level security policy also raises. Reachable
  // only if the ownership check and a write policy disagree, so it says the same thing.
  if (code === "42501") return new PackError("no such request, or it is not yours to amend");
  if (code === "23505") {
    if ((e as { constraint?: string }).constraint === "pack_documents_superseded_once") {
      return new PackError("that document has already been replaced");
    }
    return new PackError(
      "another addendum was issued at the same moment; re-read the pack and issue this one again",
    );
  }
  // 23503 foreign_key_violation: a `supersedes` naming a document outside this tender. The other
  // reference this statement could break is the version's own addendum, inserted a moment ago in
  // this transaction, so it is this one.
  if (code === "23503") {
    return new PackError("the document being superseded is not part of this tender");
  }
  // 23514 check_violation: a column refused a value, which is a caller bug rather than a state.
  if (code === "23514") return new PackError("that addendum is not storable as given");
  return e as Error;
}

function asPackError(e: unknown): Error {
  const code = (e as { code?: string }).code;
  // 42501 insufficient_privilege, which is also what a refused row-level security policy raises.
  if (code === "42501") {
    return new PackError("no such request, or it is not yours to add documents to");
  }
  // 23503 foreign_key_violation: the superseded row does not exist, or belongs to another tender.
  if (code === "23503") {
    return new PackError("the document being superseded is not part of this tender");
  }
  // 23505 unique_violation: something already supersedes that row, so the pack would have two
  // live successors to one document and no way to say which is current.
  if (code === "23505") {
    return new PackError("that document has already been replaced");
  }
  // 23514 check_violation: a value the column refuses, which is a caller bug rather than a state.
  if (code === "23514") return new PackError("that pack document is not storable as given");
  return e as Error;
}
