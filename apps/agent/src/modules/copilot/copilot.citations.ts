/**
 * Citations that can be checked, and what happens to the ones that cannot.
 *
 * A citation nobody can follow is worse than none at all: it manufactures confidence. So a citation
 * here is not a sentence like "as several suppliers noted" — it is a reference to a source that
 * exists, carrying the words that were read, and it is resolved against the real text before the
 * analysis is shown to anybody. A quote the model composed itself does not resolve, and a statement
 * left with no resolved citation is dropped rather than shown unsourced.
 *
 * Matching is on normalised text, not bytes. A model that re-wraps a line, straightens a curly
 * apostrophe or changes case still resolves; a model that paraphrases does not. That is the line
 * this file is drawing: tolerant of typesetting, intolerant of invention.
 */

/** A source the copilot may read. Only `text` is ever sent to a model; `id` and `label` are not. */
export type CopilotSource = {
  /** The real identifier: a `documents.id` or a `request_responses.id`. */
  id: string;
  kind: "document" | "response";
  /** What a buyer should see next to a citation: a filename, or the responding organisation. */
  label: string;
  /** Extracted plain text. Commercially sensitive: never logged, never written to disk. */
  text: string;
};

/**
 * A source as the model sees it: a positional alias and the text, and nothing else.
 *
 * The alias is the privacy boundary and the third no-ranking gate at once. The model is never told
 * whose response it is reading, so it cannot prefer a name it does not have, and the most it can do
 * in prose is write "S2" — which `copilot.analysis.ts` drops, and which would be visible nonsense
 * if it ever reached a page rather than a quiet recommendation.
 */
export type AliasedSource = { alias: string; source: CopilotSource };

/** A citation exactly as the model emits one: an alias and words it claims to have read. */
export type RawCitation = { sourceId: string; quote: string };

/** A citation that was found in the source it names. `offset` is into the normalised text. */
export type ResolvedCitation = {
  /** The real source id, substituted for the alias once the quote checked out. */
  sourceId: string;
  kind: "document" | "response";
  label: string;
  quote: string;
  offset: number;
};

export type DropReason =
  /** The alias names no source that was supplied. The citation was invented. */
  | "unknown-source"
  /** Too short to identify anything: a four-word quote matches half the corpus. */
  | "quote-too-short"
  /** The source exists, but those words are not in it. The quote was composed. */
  | "quote-not-found";

export type DroppedCitation = {
  reason: DropReason;
  /** The alias the model used. Never the real id: there may not be one. */
  claimedSourceId: string;
  /**
   * How long the unverifiable quote was, not the quote itself.
   *
   * A fabricated quote is still a sentence the model wrote about somebody's confidential response,
   * and the drop record is the one part of this that gets logged and rendered. The length is enough
   * to tell a stray fragment from a paragraph of invention.
   */
  quoteLength: number;
};

/**
 * Shorter than this and the citation is decorative.
 *
 * "we can deliver" appears in nearly every response to nearly every RFI, so matching it proves the
 * model read something without showing what. Sixteen normalised characters is roughly three words,
 * which is the point at which a match starts being evidence.
 */
export const MIN_QUOTE_LENGTH = 16;

/**
 * Fold away everything that is typesetting rather than content.
 *
 * Case, runs of whitespace, the three dash shapes and the curly quote forms all differ between what
 * a model emits and what a PDF extractor produced, and none of those differences change what was
 * said. Anything beyond this — stemming, punctuation removal — would start letting paraphrase
 * through, which is the one thing the match exists to catch.
 */
export function normaliseText(text: string): string {
  return text
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐-―]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Positional aliases, assigned in the order given so the same corpus always aliases the same way. */
export function aliasSources(sources: CopilotSource[]): AliasedSource[] {
  return sources.map((source, i) => ({ alias: `S${i + 1}`, source }));
}

/**
 * Legal forms, so "Nordkap Components AS" also guards the stem "Nordkap Components".
 *
 * Stripped only when what is left still has two words in it. A one-word stem is where the false
 * positives live — a supplier called "Cable AS" would otherwise make "cable lead times run to
 * twelve weeks" an unsayable finding — and the full label still covers that name being written out.
 */
const LEGAL_FORM =
  /[\s,]+(?:a\/s|aps|ab|ag|as|bhd|bv|co|corp|gmbh|inc|kft|kg|limited|llc|llp|lp|ltd|nv|oy|oyj|plc|pte|pty|sa|sarl|sas|sdn|sl|spa|srl)\.?$/i;

/** Shorter than this, a label is a word rather than a name, and would match prose by accident. */
const MIN_IDENTITY_LENGTH = 3;

const escapeForRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function identityForms(label: string): string[] {
  const full = normaliseText(label);
  const forms = full.length >= MIN_IDENTITY_LENGTH ? [full] : [];
  const stem = normaliseText(full.replace(LEGAL_FORM, ""));
  if (stem !== full && stem.includes(" ") && stem.length >= MIN_IDENTITY_LENGTH) forms.push(stem);
  return forms;
}

/**
 * Whether a sentence names one of the sources by its real-world name.
 *
 * The alias scheme was the whole of this gate while the corpus was response bodies: the model was
 * never told who wrote which one, so it could not prefer a name it did not have. A document breaks
 * that. A supplier's quotation carries their name in its letterhead, their footer and their email
 * address, so the text itself hands the model the identity the aliases withheld — and "the two
 * strongest answers came from Nordkap" is a recommendation no key scan and no alias regex catches.
 *
 * So the labels, which never leave the agent, are checked against the prose the model sent back.
 * Matching is on whole words of the normalised text and never on fragments, because a finding
 * dropped for a false positive is a finding the buyer does not get.
 *
 * This does not stop a model describing a respondent without naming one; nothing can. It stops the
 * output being useful for picking one.
 */
export function namesASource(statement: string, aliased: AliasedSource[]): boolean {
  const haystack = normaliseText(statement);
  for (const { source } of aliased) {
    for (const needle of identityForms(source.label)) {
      // Not \b: a label may end in a bracket or a dot, where \b means the opposite of what is
      // wanted. Alphanumeric neighbours are what must be excluded, so they are, explicitly.
      const bounded = new RegExp(`(^|[^a-z0-9])${escapeForRegExp(needle)}([^a-z0-9]|$)`);
      if (bounded.test(haystack)) return true;
    }
  }
  return false;
}

/**
 * Resolve one citation, or say why it could not be.
 *
 * Never throws and never guesses a source: an alias that was not supplied is a fabrication, not a
 * near miss to be matched against the corpus by content. Searching every source for the quote would
 * "rescue" the citation and hide the fact that the model cited something that does not exist.
 */
export function resolveCitation(
  citation: RawCitation,
  aliased: AliasedSource[],
): { resolved: ResolvedCitation } | { dropped: DroppedCitation } {
  const quote = normaliseText(citation.quote ?? "");
  const claimedSourceId = String(citation.sourceId ?? "");
  const drop = (reason: DropReason) => ({
    dropped: { reason, claimedSourceId, quoteLength: quote.length },
  });

  const match = aliased.find((a) => a.alias === claimedSourceId);
  if (!match) return drop("unknown-source");
  if (quote.length < MIN_QUOTE_LENGTH) return drop("quote-too-short");

  const offset = normaliseText(match.source.text).indexOf(quote);
  if (offset < 0) return drop("quote-not-found");

  return {
    resolved: {
      sourceId: match.source.id,
      kind: match.source.kind,
      label: match.source.label,
      quote: citation.quote.trim(),
      offset,
    },
  };
}

/** Resolve a list, keeping the survivors and the reasons the rest did not survive. */
export function resolveCitations(
  citations: RawCitation[],
  aliased: AliasedSource[],
): { resolved: ResolvedCitation[]; dropped: DroppedCitation[] } {
  const resolved: ResolvedCitation[] = [];
  const dropped: DroppedCitation[] = [];
  for (const citation of citations) {
    const outcome = resolveCitation(citation, aliased);
    if ("resolved" in outcome) resolved.push(outcome.resolved);
    else dropped.push(outcome.dropped);
  }
  return { resolved, dropped };
}

/** What to tell a buyer about a citation that did not survive. */
export function describeDrop(drop: DroppedCitation): string {
  switch (drop.reason) {
    case "unknown-source":
      return `cited "${drop.claimedSourceId}", which is not one of the sources it was given`;
    case "quote-too-short":
      return `cited ${drop.claimedSourceId} with a quote too short to identify anything`;
    case "quote-not-found":
      return `cited ${drop.claimedSourceId} with ${drop.quoteLength} characters that do not appear in it`;
  }
}
