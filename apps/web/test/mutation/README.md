# Mutation harness for the bid surface

`mutate.py` asks one question of `test/bidSurface.test.ts`, `test/bidEligibility.test.ts` and
`test/bidReveal.test.ts`:
**would these tests notice if the behaviour they name were deleted?**

A passing suite says the code does what the tests ask. It does not say the tests ask for anything.
The bid surface is where that distinction costs money — a sealed bid committed from the wrong
address, or at a price the commitment does not hide, is unrevealable, and `RFQRegistry` forfeits the
deposit of a bid that is never revealed with no path that returns it. So every rule on this surface
has a mutation that breaks it, and the harness records which test goes red.

## Running it

```sh
python3 -I apps/web/test/mutation/mutate.py
```

Takes a few minutes. Exit 0 means every mutation produced the expected red run; exit 4 means at
least one mutation left the suite green, and the summary at the end names it. Exits 1, 2 and 3 are
the harness refusing to produce misleading evidence: a red baseline, an anchor that did not match
exactly once, and a restore that did not put the tree back.

It edits files in `apps/web` in place and restores them after each mutation, byte for byte, checked
against a pristine copy. Do not run it with uncommitted work you care about in the fourteen files
`FILES` lists.

## What it does for each mutation

1. **Applies a count-checked textual change.** Every replacement asserts an exact number of
   occurrences and stops the run on a miss, so a mutation can never silently be a no-op. Moves are
   verified by position rather than by the absence of an anchor.
2. **Proves the change landed**, by diffing the file against a pristine copy taken before anything
   was touched, and printing that diff. A change that only hit a comment is visible in the log.
3. **Runs the suite** and reads which tests failed.
4. **Restores the file** and diffs again, so a mutation cannot leak into the next one.

## Why it builds the workspace packages first

`apps/web` imports `@sealedrfq/shared`, `@sealedrfq/concordium` and `@sealedrfq/db`, and all three
ship only from gitignored `dist` directories. A bare `npx vitest run` in `apps/web` therefore passes
against whatever was compiled last, which can be anything. `build_packages()` builds all three
before the baseline is taken, and a build that fails stops the run — so a red mutation is evidence
about the code in the working tree rather than about a stale `dist`.

This is also the project rule for running these suites by hand: `pnpm test` from `apps/web`, or
build the three packages before naming a single file.

## Adding a mutation

```python
@mutation(
    "what the mutation breaks, in a sentence",
    "the exact test name that must go red",
)
def _():
    replace("lib/v2/bidCommit.ts", "<the line as it is>", "<the line broken>")
```

Two rules, both learned from mutations that came back green:

- **Mutate the shipped call site, not a function beside it.** A mutation that breaks a helper
  nobody calls proves the helper has a test, not that the surface uses it.
- **Assert on the use, not on the name.** `toContain("SOME_CONSTANT")` is satisfied by the import
  at the top of the file, and `toContain("account: address")` is satisfied by the first of four
  calls. Count occurrences, bound your slices at the next declaration, and forbid the defect rather
  than requiring the fix.

The baseline must be green before anything is mutated, so run the suites first if you are unsure.

## Check the tree with `git status`, not with the suite

**A green suite is not evidence of a clean tree; `git status` is.**

A mutation with two `replace` calls can abort between them — `replace()` exits on a miss without
calling `restore()` — and then the first write stays on disk. This happened twice in one round. The
second time it was checked by running the suite, which came back fully green, and the tree was declared
clean. **It was not.** The mutated form still satisfied the regex of the test that should have reddened
it, so the residue was invisible to the only check being run.

So: **commit your work before the final harness run.** Then `git status --porcelain` is a real check
rather than a comparison against something you have been editing, and the run's own restores are the
only thing that can have touched the tree. Quote what it said in your report.

## The ways a mutation has actually lied here

Eight, all of them observed on this branch rather than imagined:

1. **It comes back green.** The code is right and the evidence for it is dead. Nine mutations came back
   green in a single round and five were genuine dead evidence. A green mutation is a finding to report,
   never a result to accept.
2. **A test pinned to a mechanism** ratifies whatever that mechanism does — including a mistake made in
   the same commit. Four occurrences. Assert the rule and the value carrying it, not a bare expression
   fragment.
3. **An invariant defeated by deleting a declaration.** Emptying one declaration table left all 276,480
   enumerated states passing. A declaration-driven property is only as strong as the declaration's
   completeness, and nothing inside the property can tell you the declaration is short.
4. **A composition defect**: every function correct, the order they are wired in wrong. Found by
   composing the real functions in the component's own order by hand; invisible to 181 mutations and
   345,600 enumerated states. Enumeration proves properties of a function and nothing about its callers.
5. **An assertion satisfied by appending.** `reword` appends, so `toContain(sentence)` is satisfied by
   any longer string containing it. Compare whole strings.
6. **A roster regex that cannot see the declaration it covers.** `([A-Z_]+_SAY) =$` misses a one-line
   declaration; `\b` admits it without admitting `X_SAYING`.
7. **An anchor drifting onto a neighbouring function.** A positional anchor matched exactly once — in a
   function inserted later that happened to end the same way — so the count check saw nothing and the
   mutation went green while an unrelated test reddened. Scope an anchor to a slice, not to a file.
8. **An absent-anchor check matching the original text inside a comment.** Strip comments before
   asserting a module does not contain something; a header that discusses `Date.now()` in prose is not
   a clock.

And one that is not about mutations but kills assertions the same way: **`not.toContain` over an empty
slice passes vacuously.** Assert the slice's own bounds were found before asserting anything about its
contents.

## Where the mutated text must not be

`mutate.py` is a module with its own `replace`. **Never write a script that imports or `exec`s it** — a
stub named like one of its functions is silently replaced by the real one, which is how a throwaway
anchor checker once ran the real mutations against the working tree and wrote about thirteen files
before an anchor mismatch stopped it. Run it as a subprocess, and run anchor checks against a copy.
