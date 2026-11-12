import { createHash } from "node:crypto";
import type { PackFile } from "@sealedrfq/shared";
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

/** A uuid, so a malformed id asks about something that cannot exist rather than raising a cast error. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const KINDS: readonly PackFile["kind"][] = ["reference", "returnable", "process"];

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
 * Add one version of one file to a tender's pack.
 *
 * `supersedes` names the row this replaces, which is how a revision is recorded: the old row keeps
 * its bytes and leaves the effective set, and a bid that cited it stays checkable. Writing is the
 * owning organisation's alone — an invited supplier reads the pack and never writes to it — and
 * the policy decides that, not this function.
 */
export async function addPackDocument(
  userId: string,
  orgId: string,
  input: {
    requestId: string;
    kind: PackFile["kind"];
    filename: string;
    bytes: Buffer;
    supersedes?: string;
  },
): Promise<{ id: string; contentSha256: string }> {
  if (!UUID.test(input.requestId)) throw new PackError("that is not a request id");
  if (input.supersedes !== undefined && !UUID.test(input.supersedes)) {
    throw new PackError("that is not a pack document id");
  }
  if (!KINDS.includes(input.kind)) {
    throw new PackError(`a pack document is ${KINDS.join(", ")}, not "${input.kind}"`);
  }
  assertPlainFilename(input.filename);

  const contentSha256 = createHash("sha256").update(input.bytes).digest("hex");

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

      /*
       * Bytes second, row third, and nothing is deleted if the row does not land. Past the
       * ownership check the remaining ways to fail are a bad `supersedes` or a refused CHECK, and
       * those leave an unreferenced blob that is collectable later. A row whose bytes are missing
       * is a pack document that 404s, which is the failure this whole table exists to prevent, so
       * the ordering errs that way deliberately.
       */
      await blobStore().put(contentSha256, input.bytes);

      const { rows } = await q.query<{ id: string }>(
        `INSERT INTO pack_documents
           (request_id, org_id, kind, filename, content_sha256, byte_size, media_type, supersedes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          input.requestId,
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
    } catch (e) {
      if (e instanceof PackError) throw e;
      throw asPackError(e);
    }
  });
}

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
  const rows = await withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<{
      id: string;
      filename: string;
      content_sha256: string;
      kind: PackFile["kind"];
    }>(
      `SELECT d.id, d.filename, d.content_sha256, d.kind
         FROM pack_documents d
        WHERE d.request_id = $1
          AND NOT EXISTS (SELECT 1 FROM pack_documents s WHERE s.supersedes = d.id)
        ORDER BY d.created_at, d.id`,
      [requestId],
    );
    return rows;
  });
  return rows.map((r) => ({
    id: r.id,
    filename: r.filename,
    contentSha256: assertBareSha256(r.content_sha256),
    kind: r.kind,
  }));
}

/**
 * The bytes of one pack document, including one that has been superseded.
 *
 * Serving a replaced version is the point: "which version did this bid answer?" is answerable only
 * while the old bytes are still there. Entitlement is the row's policy, so a document id is not a
 * capability and guessing one gains nothing.
 */
export async function packDocumentBytes(
  userId: string,
  orgId: string,
  documentId: string,
): Promise<{ filename: string; bytes: Buffer }> {
  if (!UUID.test(documentId)) throw new PackError("no such pack document");
  const row = await withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<{ filename: string; content_sha256: string }>(
      "SELECT filename, content_sha256 FROM pack_documents WHERE id = $1",
      [documentId],
    );
    return rows[0] ?? null;
  });
  if (!row) throw new PackError("no such pack document, or it is not yours to read");

  const key = assertBareSha256(row.content_sha256);
  let bytes: Buffer;
  try {
    bytes = await blobStore().get(key);
  } catch {
    // The row is the thing that says the document exists, so missing bytes are a storage fault
    // rather than a permission answer, and saying "not found" would misdescribe it.
    throw new PackError("the stored file for that pack document could not be read");
  }
  // The key is the hash, so the store is self-verifying at no cost beyond one pass over the bytes.
  // A pack document is evidence about what a supplier was asked to price; handing back altered
  // bytes under a hash that a manifest root commits to would make that evidence a lie.
  if (createHash("sha256").update(bytes).digest("hex") !== key) {
    throw new PackError("the stored file did not match its content hash and was not returned");
  }
  return { filename: row.filename, bytes };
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
