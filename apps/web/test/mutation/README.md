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
