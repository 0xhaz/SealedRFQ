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
 * stop being equivalent, which is red there.
 *
 * AND ONLY THERE, WHICH THIS COMMENT USED TO OVERCLAIM. It said narrowing was also red at the
 * commit surface's own completeness count; a reviewer measured it and it is not, because every one
 * of that component's declarations is two-line, so the narrow pattern sees all of them and the
 * count stays green. The regression test in the reveal suite is the whole of this shape's
 * evidence. A prose overclaim about evidence, in the file whose job is to prevent that, is worse
 * than no comment at all.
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
