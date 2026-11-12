import { type Hex } from "viem";
import { hashCanonical } from "./memo.js";

/**
 * The identity of one version of a tender's document pack, `sealedrfq.pack.v1`.
 *
 * A bid is priced against a pack. "Which version did you price?" has to be a string comparison,
 * not a buyer reconciling typed addendum numbers by hand, so one hash covers everything a supplier
 * relied on: the documents, the deadline, and the scoring rubric. Change any of them and the root
 * changes; a supplier presenting an old root is provably pricing something else.
 */
export const PACK_SCHEMA = "sealedrfq.pack.v1" as const;

export type PackFile = {
  filename: string;
  /** Bare lowercase hex, no 0x: the form `createHash().digest("hex")` emits and Postgres stores. */
  contentSha256: string;
  kind: "reference" | "returnable" | "process";
};

export type PackManifest = {
  schema: typeof PACK_SCHEMA;
  requestId: string;
  ordinal: number;
  deadlineAt: string;
  rubricHash: string;
  files: PackFile[];
};

// Plain code-unit comparison, not localeCompare: the order feeds a hash, so it must not vary with
// the runtime's locale or ICU version.
const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

/**
 * Stamp the schema and put files in a canonical order: content hash, then filename.
 *
 * Callers list the same files in whatever order they hold them, and the root must not care.
 * Filename is the tiebreak because two files can share bytes (a spec and an annex that is a copy);
 * content-addressing deduplicates storage, but the buyer published two documents, so both stay.
 */
export function buildManifest(input: Omit<PackManifest, "schema">): PackManifest {
  // Lowercased here, once, so a hash that took a round trip through Postgres or a caller's own
  // casing cannot yield a different root for an unchanged pack, nor reorder the files.
  const files = input.files
    .map((f) => ({ ...f, contentSha256: f.contentSha256.toLowerCase() }))
    .sort((p, q) => cmp(p.contentSha256, q.contentSha256) || cmp(p.filename, q.filename));
  return { ...input, schema: PACK_SCHEMA, rubricHash: input.rubricHash.toLowerCase(), files };
}

/** The one value a bid commits to. Key order in the object does not affect it (canonical JSON). */
export function manifestRoot(m: PackManifest): Hex {
  return hashCanonical(m);
}

export type ManifestMatch = "current" | "stale" | "unknown";

/**
 * Compare a root a supplier presented with the roots the tender has published.
 *
 * "Current" is the highest ordinal, not the last array element, so any caller ordering gives the
 * same answer. Hex is compared case-insensitively since the same hash arrives in either case.
 */
export function matchManifest(
  presented: Hex,
  roots: { ordinal: number; root: Hex }[],
): ManifestMatch {
  const want = presented.toLowerCase();
  const hit = roots.find((r) => r.root.toLowerCase() === want);
  if (!hit) return "unknown";
  const newest = Math.max(...roots.map((r) => r.ordinal));
  return hit.ordinal === newest ? "current" : "stale";
}
