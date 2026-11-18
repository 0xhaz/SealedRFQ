/**
 * EVERY SENTENCE A MODULE EXPORTS, read off its source rather than from an import.
 *
 * ONE SHAPE ON THIS BRANCH, AND THIS IS IT. Several tests ask a module what sentences exist — the
 * reveal surface's claims roster and its written-out literals, and the commit surface's
 * completeness count — and each is only as wide as this pattern. Two copies that must agree and can
 * drift is the duplication this repository treats as a defect, and it had already happened once:
 * the pattern was `([A-Z_]+_SAY) =$` until a reviewer measured what that cannot see, and the
 * narrow form then reappeared in a second file the moment a second test needed it.
 *
 * WHAT THE NARROW FORM COULD NOT SEE: a ONE-LINE declaration (`export const X_SAY = "…";`) matched
 * nothing, so such a sentence was invisible to every piece of the literal-and-reword machinery, and
 * had been since the machinery was written. A sentence no test knows about is the failure all of
 * these tests exist to prevent.
 *
 * `\b` instead of ` =` is what admits the one-line form without admitting `X_SAYING`. The rule and
 * not the pattern is what is tested, in `test/bidReveal.test.ts`: narrow it back and the two forms
 * stop being equivalent, which is red there and red at the commit surface's own completeness count.
 *
 * It returns a fresh regex each call because `g` carries `lastIndex` between uses.
 */
export const sentenceRoster = () => /^export const ([A-Z_0-9]+_SAY)\b/gm;

/** The names of every sentence `source` exports, in the order it declares them. */
export const sentencesIn = (source: string): string[] =>
  [...source.matchAll(sentenceRoster())].map((m) => m[1]);
