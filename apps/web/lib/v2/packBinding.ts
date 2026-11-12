/**
 * Which version of a tender's document pack did a bid answer?
 *
 * Pure judgment and wording: no database, no session, no enforcement. Whether a stale or unbound
 * bid may be submitted or opened is a later sub-project's gate; this only says what the bid is.
 */
import { type ManifestMatch, matchManifest } from "@sealedrfq/shared";
import type { Hex } from "viem";

export type { ManifestMatch };

export type BindingVersion = { ordinal: number; manifestRoot: Hex };

export type Binding = {
  /** "absent" is a bid that presented nothing, which is not the same as one presenting a foreign root. */
  match: ManifestMatch | "absent" | "no-pack" | "unreadable";
  heading: string;
  detail: string;
};

/**
 * Describe the binding between a bid's presented root and the tender's published versions.
 *
 * Untyped-input behaviour (nothing here throws):
 * - null, undefined or "" presented: "absent". Any other non-string or malformed root (wrong
 *   length, no 0x) is something presented that answers nothing: "unknown".
 * - Case is matchManifest's job (it lowercases both sides); not repeated here.
 * - An unreadable version list: "unreadable". A row (a hole in a sparse array included) that is not
 *   an object, has a root that is not 0x plus 64 hex digits, or a non-finite ordinal, or a `versions` that is not an array, makes the whole answer
 *   "unreadable" (it does not throw, and it does not drop the row). Ordinal decides which version is
 *   newest, so a dropped row could be the newest one: a bid for it would then read stale or unknown.
 *   A partially-read list cannot yield a trustworthy verdict, only an honest refusal to give one.
 *   Unreadable is checked before the presented root is judged.
 * - An empty array: "no-pack", meaning exactly that there are no versions. It is not "unknown"
 *   ("unknown" says the bid answers something else, which accuses the bidder, when the anomaly is
 *   the tender's) and not "unreadable" (nothing failed to read; there is nothing to read).
 * - Duplicate ordinals or the same root under two ordinals: the highest ordinal wins, so the
 *   verdict does not depend on the order the caller listed versions in.
 */
const VERSION_ROOT = /^0x[0-9a-f]{64}$/i;

export function describeBinding(
  presented: Hex | null | undefined,
  versions: ReadonlyArray<BindingVersion>,
): Binding {
  if (presented === null || presented === undefined || (presented as string) === "") {
    return {
      match: "absent",
      heading: "No document reference on this bid",
      detail:
        "This bid does not say which version of the tender documents it was priced against. " +
        "That usually means it was placed before bids recorded this, or through software that does not. " +
        "It is not evidence that the bid answers different documents; ask the bidder to confirm which version they priced.",
    };
  }

  // The two sides are judged differently on purpose. The presented root is bid-side data: a
  // wrong-shaped one is an honest finding about the bid, so it reads "unknown". A version row is
  // tender-side data, so its root must be a well-formed hash: a corrupted stored root on the newest
  // row would make a bid carrying the real newest root read stale or unknown, an accusation caused
  // by our own record. Array.from turns a hole in a sparse array into an undefined row (which fails
  // the check) instead of being skipped, as Array.prototype.every would.
  const rows = Array.isArray(versions) ? Array.from(versions) : null;
  const readable =
    rows?.every(
      (v) =>
        v !== null &&
        typeof v === "object" &&
        // Load-bearing, not redundant with the regex below: RegExp.test coerces, so an array
        // holding a valid root (or a String object) passes it, and an array then throws inside
        // matchManifest (r.root.toLowerCase is not a function). Only a primitive string gets through.
        typeof v.manifestRoot === "string" &&
        VERSION_ROOT.test(v.manifestRoot) &&
        Number.isFinite(v.ordinal),
    ) === true;
  if (!readable || rows === null) return unreadable();

  if (rows.length === 0) {
    return {
      match: "no-pack",
      heading: "This tender has no published documents",
      detail:
        "The tender has no published version of its documents, so there is nothing to check this bid against. " +
        "That is a fact about the tender, not a finding about the bid, which may be perfectly sound.",
    };
  }

  // Descending by ordinal, so matchManifest's first-hit rule resolves a root listed under two
  // ordinals to the highest one whatever order the caller listed them in.
  const usable = [...rows].sort((a, b) => b.ordinal - a.ordinal);

  // matchManifest lowercases its input, so a non-string would throw there: it answers nothing.
  const match: ManifestMatch =
    typeof presented !== "string"
      ? "unknown"
      : matchManifest(
          presented,
          usable.map((v) => ({ ordinal: v.ordinal, root: v.manifestRoot })),
        );
  const newest = usable[0].ordinal;

  if (match === "current") {
    return {
      match,
      heading: "Priced against the current documents",
      detail: `This bid was priced against version ${newest} of the tender documents, which is the latest version.`,
    };
  }

  if (match === "stale") {
    // Recover the ordinal by asking matchManifest about one version at a time, so the matching
    // rule (case, shape) lives only there. Walking highest first keeps the duplicate-root tie-break.
    const hit = usable.find(
      (v) =>
        matchManifest(presented as Hex, [{ ordinal: v.ordinal, root: v.manifestRoot }]) !==
        "unknown",
    );
    // Unreachable: the match came from this same list through this same function, so some row
    // matches. Kept (not thrown, not tested) because this function never throws, and a defect
    // here must not become "version undefined" in front of a buyer.
    if (!hit) return unreadable();
    return {
      match,
      heading: "Priced against an earlier version of the documents",
      detail: `This bid was priced against version ${hit.ordinal} of the tender documents; version ${newest} is now current, so the bid may not reflect what changed since. Whether that matters is your call: you can accept the bid as it stands, ask the bidder to re-confirm against the current version, or set it aside.`,
    };
  }

  return {
    match,
    heading: "Does not match these tender documents",
    detail:
      "The document reference on this bid does not match any version published for this tender, " +
      "so it appears to answer a different set of documents, or the reference is damaged. " +
      "Check with the bidder before relying on its price.",
  };
}

function unreadable(): Binding {
  return {
    match: "unreadable",
    heading: "The tender's list of document versions could not be read",
    detail:
      "The record of which versions of the tender documents have been published could not be read, " +
      "so this bid cannot be checked against them. That is a problem with the record, not a finding about the bid or the bidder, " +
      "and it does not mean no documents were published. Try again, and report it if it persists.",
  };
}
