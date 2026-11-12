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
  match: ManifestMatch | "absent" | "no-pack";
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
 * - Versions with a non-string root or non-finite ordinal are dropped before matching, so one bad
 *   row cannot hide the rest. If that leaves none, the answer is the empty-list answer.
 * - No usable versions: "no-pack", not "unknown". "unknown" says the bid answers something else,
 *   which accuses the bidder; here the anomaly is the tender's (nothing published to bind to), and
 *   the bid may be honest. An empty list and a list whose every row was dropped as malformed are
 *   treated the same: either way there is nothing to compare against, so no binding to describe.
 * - Duplicate ordinals or the same root under two ordinals: the highest ordinal wins, so the
 *   verdict does not depend on the order the caller listed versions in.
 */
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

  const usable = (Array.isArray(versions) ? versions : [])
    .filter(
      (v) =>
        v !== null &&
        typeof v === "object" &&
        typeof v.manifestRoot === "string" &&
        Number.isFinite(v.ordinal),
    )
    .sort((a, b) => b.ordinal - a.ordinal);

  if (usable.length === 0) {
    return {
      match: "no-pack",
      heading: "This tender has no published documents",
      detail:
        "No version of the tender documents has been published, so there is nothing this bid can be checked against. " +
        "That is about the tender, not the bid: the bidder has not done anything wrong, and the bid may be perfectly sound.",
    };
  }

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
    // Same tie-break as above: usable is sorted by descending ordinal, so find() hits the highest.
    const want = String(presented).toLowerCase();
    const hit = usable.find((v) => v.manifestRoot.toLowerCase() === want);
    return {
      match,
      heading: "Priced against an earlier version of the documents",
      detail: `This bid was priced against version ${hit?.ordinal} of the tender documents; version ${newest} is now current, so the bid may not reflect what changed since. Whether that matters is your call: you can accept the bid as it stands, ask the bidder to re-confirm against the current version, or set it aside.`,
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
