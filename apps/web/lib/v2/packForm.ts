import type { PackFile } from "@sealedrfq/shared";

/**
 * Read one pack document out of a posted upload, or refuse it.
 *
 * Separated from the server action so it can be tested without Clerk, a database or a blob store —
 * the same split as `profileForm.ts`. The validation that *binds* lives in `addPackDocument` and in
 * the column constraints it mirrors; what lives here is the translation, and the translation is
 * where this codebase has lost data before.
 *
 * Every rule below is a refusal. None of them picks a value when the form did not supply one, and
 * that is the whole design: `createRequestAction` once read
 * `form.get("type") === "RFQ" ? "RFQ" : "RFI"`, so every RFP posted to it became an RFI — no error
 * anywhere, the buyer told their request was created, and the wrong kind of request stored. The
 * bug was reported as "I only see RFI and RFQ, there's no RFP?". A pack document's `kind` is that
 * field's exact shape: three values, one of which looks like a safe default. It is not a safe
 * default. A returnable stored as a reference is a template the bid is never asked to complete,
 * and nothing downstream could tell that it had been changed.
 */
export class PackFormError extends Error {}

/**
 * The kinds a buyer may choose, which must be every kind the manifest can carry.
 *
 * `satisfies` ties this list to the data layer's union in one direction and `Exhaustive` below
 * ties it in the other. Both are needed: a list that is merely a subset compiles cleanly and is
 * precisely the RFP bug — the type existed in the enum, in the validator and in the publish path,
 * and only the form had never offered it, so a buyer could not pick it and nobody noticed.
 */
export const PACK_DOCUMENT_KINDS = [
  "reference",
  "returnable",
  "process",
] as const satisfies readonly PackFile["kind"][];

export type PackDocumentKind = (typeof PACK_DOCUMENT_KINDS)[number];

/** Fails to compile if the manifest gains a kind this form does not offer. */
type Exhaustive = Exclude<PackFile["kind"], PackDocumentKind> extends never ? true : never;
const _exhaustive: Exhaustive = true;
void _exhaustive;

/**
 * The largest document this surface can accept, and why it is a number here rather than a policy.
 *
 * The spec puts size limits in configuration — "enforced before upload begins rather than after" —
 * and notes that real packs run to gigabytes. This is not that limit. A server action POSTs its
 * whole `FormData` back to the page, and Next.js caps an action request at 1MB unless
 * `serverActions.bodySizeLimit` says otherwise, so an upload through this control cannot exceed
 * that however the pack store is configured. Refusing here, with the number in the sentence, is the
 * difference between a buyer being told what to do and a framework error that says
 * "Body exceeded 1 MB limit". The headroom is for the other fields and the multipart framing.
 *
 * Raising it is a `next.config.ts` change plus, past a few megabytes, an upload that does not go
 * through a server action at all. Neither is this task's file.
 */
export const MAX_PACK_DOCUMENT_BYTES = 900_000;

/** What `addPackDocument` takes, less the `supersedes` the action reads separately. */
export type PackDocumentUpload = {
  kind: PackDocumentKind;
  filename: string;
  bytes: Buffer;
};

type Posted = { get(name: string): FormDataEntryValue | null };

/**
 * The kind, the filename and the bytes, in the order in which refusing costs least.
 *
 * The kind is checked before the file is touched, so a mis-set select does not read a megabyte off
 * the wire first; the size is checked from `File.size` before `arrayBuffer()`, so an oversized
 * upload is refused without being buffered.
 */
export async function packDocumentFromForm(form: Posted): Promise<PackDocumentUpload> {
  const kind = form.get("kind");
  if (typeof kind !== "string") {
    throw new PackFormError(
      `choose what kind of document this is: ${PACK_DOCUMENT_KINDS.join(", ")}`,
    );
  }
  // Checked against the list rather than switched on with a fallback, which is the only difference
  // between this function and the bug it was written against.
  if (!(PACK_DOCUMENT_KINDS as readonly string[]).includes(kind)) {
    throw new PackFormError(`a pack document is ${PACK_DOCUMENT_KINDS.join(", ")}, not "${kind}"`);
  }

  const file = form.get("file");
  // A text value in a file field has no bytes in it, and `String(file)` on a File is
  // "[object File]" — the shape of mistake that reaches the database looking like a filename.
  if (!(file instanceof File)) {
    throw new PackFormError("choose a file to add to the pack");
  }

  /*
   * Trimmed, and refused when nothing is left.
   *
   * An untouched file input posts a File with an empty name and no bytes, so the empty case is the
   * ordinary one: a buyer who pressed the button without choosing anything. Whitespace is the same
   * refusal because a name of spaces is a name nobody can read or ask for.
   *
   * Trimming at all is a deliberate edit to what was posted, and it is the one edit this function
   * makes. The filename is hashed into the manifest root and set in a download's
   * Content-Disposition, so a trailing space is an invisible difference that changes the root and
   * that no buyer can see in a file list. Nothing else about the name is touched — see the path
   * note below.
   */
  const filename = file.name.trim();
  if (filename === "") {
    throw new PackFormError("that file has no name, so there is nothing to publish it as");
  }

  /*
   * A path in the filename is refused by `assertPlainFilename` in `packs.ts` and by the column's
   * own CHECK, both before any bytes are written, and the action reports that sentence verbatim. It
   * is deliberately not re-checked here, and the directory part is deliberately not stripped:
   * basenaming would publish the file under a name the buyer never chose, which is the same class
   * of silent substitution as the kind fallback above.
   */

  if (file.size === 0) {
    throw new PackFormError(
      "that file is empty, so there would be nothing in the pack for a bidder to read",
    );
  }
  if (file.size > MAX_PACK_DOCUMENT_BYTES) {
    throw new PackFormError(
      `a pack document added here is at most ${MAX_PACK_DOCUMENT_BYTES} bytes, and that one is ${file.size}`,
    );
  }

  return { kind: kind as PackDocumentKind, filename, bytes: Buffer.from(await file.arrayBuffer()) };
}

/**
 * An ISO 8601 instant in UTC, which is what the browser sends and the only thing accepted.
 *
 * `<input type="datetime-local">` has no time zone in it, so `new Date("2026-12-01T17:00")` is
 * read in whatever zone the process runs in — the server's, not the buyer's. A deadline read in the
 * wrong zone is hours of bidding time that nobody agreed to, fixed into a manifest root and
 * movable afterwards only by an addendum. So the control converts in the browser and this refuses
 * anything that is not already an instant.
 */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

export function packDeadlineFromForm(form: Posted, now: Date = new Date()): Date {
  const raw = form.get("deadlineAt");
  if (typeof raw !== "string" || !ISO_INSTANT.test(raw)) {
    throw new PackFormError("set the date and time bidding closes");
  }
  const at = new Date(raw);
  // A well-formed string can still be an impossible instant: "2026-13-45T00:00:00Z" matches the
  // pattern and parses to Invalid Date, which compares false against every bound below.
  if (Number.isNaN(at.getTime())) {
    throw new PackFormError("set the date and time bidding closes");
  }
  if (at.getTime() <= now.getTime()) {
    throw new PackFormError(
      "that deadline has already passed, and a published deadline can only be moved later, by an addendum",
    );
  }
  return at;
}
