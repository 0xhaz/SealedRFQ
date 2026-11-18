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
 * not the pattern is what is tested: the two regression tests in `test/bidReveal.test.ts` named
 * "the roster that tells the sentence tests what exists" compare both declaration forms against
 * this pattern, so narrowing it back is red there.
 *
 * THIS COMMENT HAS CLAIMED TOO MUCH TWICE, so it now claims less on purpose. It said once that
 * narrowing was also red at the commit surface's completeness count, which was measured false; the
 * replacement said that the reveal regression test was the whole of this shape's evidence AND ONLY
 * THERE, which was measured false too — `app/app/[org]/requests/[id]/bid/actions.ts` declares two
 * sentences on one line, so `test/bidSentences.test.ts`'s check over that file reddens as well. A
 * comment that names where the evidence IS cannot go stale the way one that rules out where it is
 * not does, so this one names only that, and the tests are the inventory.
 *
 * It returns a fresh regex each call because `g` carries `lastIndex` between uses.
 */
export const sentenceRoster = () => /^export const ([A-Z_0-9]+_SAY)\b/gm;

/** The names of every sentence `source` exports, in the order it declares them. */
export const sentencesIn = (source: string): string[] =>
  [...source.matchAll(sentenceRoster())].map((m) => m[1]);

/**
 * The literal one `export const NAME = "…";` declares, read out of a module's source.
 *
 * Here rather than in one suite because three of them need it. `toContain` on a sentence is NOT a
 * substitute: it is satisfied by an APPENDED clause, since the original stays a substring of the
 * longer one — six rewording mutations landed against exactly that and came back green. This
 * returns the whole declared string so a caller can compare it with `toBe`, which is what the
 * suites that can import their constants get for free.
 *
 * IT CANNOT READ AN ESCAPED DOUBLE QUOTE, and it fails loudly rather than silently when it meets
 * one: the extracted string stops at the escape and the caller's `toBe` fails. Measured across
 * every `*_SAY` in `lib/v2/bidTender.ts`, `bid/actions.ts`, `bid/page.tsx` and `CommitBid.tsx` —
 * 35 of them — and not one contains a `\"`. A sentence that needs one needs this reader extended
 * first.
 */
export const declaredSay = (source: string, name: string): string => {
  const at = source.indexOf(`export const ${name} =`);
  if (at < 0) throw new Error(`declaredSay: ${name} is not declared in that source`);
  const body = source.slice(at);
  const open = body.indexOf('"');
  const close = body.indexOf('";', open);
  if (open < 0 || close < open) {
    throw new Error(`declaredSay: ${name} does not declare a double-quoted string`);
  }
  return body.slice(open + 1, close);
};
