#!/usr/bin/env python3
"""Mutation harness for the bid surface: the commit half, its two fix rounds, and the reveal.

For every rule: apply a count-checked textual mutation, PROVE IT LANDED by diffing the file
against a pristine copy taken before anything was touched, and only then run the suite and read
which tests failed. Restore afterwards and diff again to prove the tree is back.

The nine ways this evidence can lie are addressed as follows:
  - silent sed no-op .......... every replacement asserts an exact occurrence count
  - anchor-absence on a move .. moves are verified by line position, not by absence
  - partially applied swap .... the count assertion covers each half separately
  - numstat blind to untracked  git is not used; the pristine copy is
  - numstat reports my rewrite  the diff is computed per mutation against the pristine copy
  - original in a comment ..... the diff is printed, so a comment-only change is visible
  - anchor as a declaration ... the printed diff shows what line changed
  - anchor moved by formatter . nothing reformats between the copy and the diff; biome cannot
                                reach these files at all, because `web/**` in biome.json's
                                files.ignore matches `apps/web/**`
  - baseline already red ...... the baseline run is first and must be fully green

AND A TENTH, WHICH FIX ROUND 1 ADDED. `npx vitest run` in `apps/web` can pass against stale
compiled output, because all three workspace packages ship only from gitignored `dist`
directories. So the three are BUILT here before the baseline, in the harness rather than beside
it, and a build that fails stops the run. Without that, 23 red runs were evidence despite the
project's own rule rather than under it.

AND AN ELEVENTH, WHICH MOVING THIS FILE INTO THE REPOSITORY ADDED. A harness that lives in a
session scratchpad and names two absolute paths is evidence nobody else can re-run: the claim
"48/48" was unverifiable the moment that session ended. Every path is now derived from this file's
own location, and the pristine copy goes to a temporary directory rather than next to the suite.

Run it from anywhere:  python3 -I apps/web/test/mutation/mutate.py
"""

import difflib
import io
import os
import re
import shutil
import subprocess
import sys
import tempfile

# Derived from this file's own location (apps/web/test/mutation/mutate.py), so the harness works
# from any checkout and from any working directory. It was previously two absolute paths in a
# session scratchpad, which is why two rounds of evidence could not be reproduced by anyone else.
HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.dirname(os.path.dirname(HERE))
REPO = os.path.dirname(os.path.dirname(WEB))

# A temporary directory and not a path inside the repository: the pristine copy is scaffolding, and
# a copy of fourteen source files sitting in `test/` is a thing someone would eventually edit.
PRISTINE = tempfile.mkdtemp(prefix="sealedrfq-mutation-pristine-")

FILES = [
    "lib/bidStore.ts",
    "lib/v2/bidCommit.ts",
    "lib/v2/bidReceipt.ts",
    "lib/v2/bidReveal.ts",
    "lib/v2/bidEligibility.ts",
    "lib/v2/bidTender.ts",
    "app/app/[org]/requests/[id]/bid/page.tsx",
    "app/app/[org]/requests/[id]/bid/actions.ts",
    "app/app/[org]/requests/[id]/page.tsx",
    "components/workspace/CommitBid.tsx",
    "components/workspace/RevealBid.tsx",
    "components/workspace/AttachProposal.tsx",
    "test/bidSurface.test.ts",
    "test/bidEligibility.test.ts",
    "test/bidReceipt.test.ts",
    "test/bidReveal.test.ts",
    "test/bidSentences.test.ts",
    "test/sentenceRoster.ts",
]

# Five files, one vitest run. `--root` from the repository root is what produces false failures
# here, not naming several suites in one invocation.
SUITE = [
    "npx",
    "vitest",
    "run",
    "test/bidSurface.test.ts",
    "test/bidEligibility.test.ts",
    "test/bidReceipt.test.ts",
    "test/bidSentences.test.ts",
    "test/bidReveal.test.ts",
]

# apps/web imports three workspace packages that exist only as gitignored `dist` output, so a bare
# `vitest run` can pass against whatever was compiled last. Built here, before the baseline.
BUILDS = [
    ["pnpm", "--filter", "@sealedrfq/shared", "build"],
    ["pnpm", "--filter", "@sealedrfq/concordium", "build"],
    ["pnpm", "--filter", "@sealedrfq/db", "build"],
]


def build_packages():
    for cmd in BUILDS:
        p = subprocess.run(cmd, cwd=REPO, capture_output=True, text=True)
        print(f"  {' '.join(cmd)} -> exit {p.returncode}")
        if p.returncode != 0:
            print((p.stdout + p.stderr)[-2000:])
            print("  !! A WORKSPACE PACKAGE DID NOT BUILD. Every run below would test stale dist.")
            sys.exit(1)


def save_pristine():
    for rel in FILES:
        dst = os.path.join(PRISTINE, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copyfile(os.path.join(WEB, rel), dst)


def read(rel, root=WEB):
    return io.open(os.path.join(root, rel), encoding="utf8").read()


def write(rel, text):
    io.open(os.path.join(WEB, rel), "w", encoding="utf8").write(text)


def diff(rel):
    a = read(rel, PRISTINE).splitlines(keepends=True)
    b = read(rel).splitlines(keepends=True)
    return "".join(difflib.unified_diff(a, b, fromfile=f"pristine/{rel}", tofile=rel, n=0))


def run_suite():
    p = subprocess.run(SUITE, cwd=WEB, capture_output=True, text=True)
    out = p.stdout + p.stderr
    failed = sorted(set(re.findall(r"×\s+(.+?)(?:\s+\d+ms)?\s*$", out, re.M)))
    summary = re.findall(r"^\s+Tests .*$", out, re.M)
    collapsed = "Failed Suites" in out or "Failed to load url" in out
    return failed, (summary[-1].strip() if summary else "NO SUMMARY"), collapsed


def replace(rel, old, new, count=1):
    s = read(rel)
    got = s.count(old)
    if got != count:
        print(f"  !! ANCHOR MISMATCH in {rel}: expected {count} occurrences, found {got}")
        print(f"     anchor: {old[:120]!r}")
        sys.exit(2)
    write(rel, s.replace(old, new, count))


def move_block(rel, start, end, after):
    """Move the block from `start` up to (not including) `end` to just after the line `after`."""
    s = read(rel)
    for anchor in (start, end, after):
        if s.count(anchor) != 1:
            print(f"  !! MOVE ANCHOR MISMATCH in {rel}: {anchor[:80]!r} x{s.count(anchor)}")
            sys.exit(2)
    i = s.index(start)
    j = s.index(end)
    if not i < j:
        print("  !! MOVE anchors out of order")
        sys.exit(2)
    block = s[i:j]
    rest = s[:i] + s[j:]
    k = rest.index(after) + len(after)
    return write(rel, rest[:k] + "\n\n" + block.rstrip("\n") + "\n" + rest[k:])


MUTATIONS = []


def mutation(name, expect):
    def deco(fn):
        MUTATIONS.append((name, expect, fn))
        return fn

    return deco


# ---------------------------------------------------------------- the gate itself
@mutation(
    "THE GATE: nextCommitStep no longer requires the download",
    "does not offer the commit transaction until the reveal file has been downloaded",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        '  if (!p.fileDownloaded) return "download-the-file";\n',
        "",
    )


@mutation(
    "THE GATE, second half: CommitBid offers the transaction without asking the gate",
    "does not offer the transaction except behind mayOfferTransaction",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "    mayOfferTransaction(mode, progress) &&\n",
        "    true &&\n",
    )


@mutation(
    "the terms are no longer the first step",
    "offers nothing before the terms are accepted, however much else is done",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        '  if (!p.termsAccepted) return "accept-the-terms";\n',
        "",
    )


@mutation(
    "an open bid is walked down the sealed path",
    "asks an open bid for the terms and nothing else, because it has no secret to lose",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        '  if (mode === "open") return "send-the-transaction";\n',
        "",
    )


# ---------------------------------------------------------------- review focus 1
@mutation(
    "REVIEW FOCUS 1: lapsed nomination rows are filtered out before bidAuthority sees them",
    "refuses a company whose only nomination has lapsed, and says which",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "    nominated: input.nominated,\n",
        "    nominated: input.nominated.filter((s) => !s.revokedAt && !s.expiresAt),\n",
    )


@mutation(
    "REVIEW FOCUS 1b: every authority refusal is deferred to the commit",
    "refuses a wallet nobody nominated, which needs no price",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "  const deferred = DEFERRED_TO_COMMIT.has(verdict.say);\n",
        "  const deferred = true;\n",
    )


@mutation(
    "REVIEW FOCUS 1c: the action pre-filters the rows on the way in",
    "hands bidAuthority every nomination row and a clock it did not read itself",
)
def _():
    replace(
        "app/app/[org]/requests/[id]/bid/actions.ts",
        "  const nominated: BidSigner[] = bidSignersFrom(signers);",
        "  const nominated: BidSigner[] = bidSignersFrom(signers).filter((s) => !s.revokedAt);",
    )


# ---------------------------------------------------------------- review focus 2 scale
@mutation(
    "REVIEW FOCUS 3: the price is read in whole units instead of millionths",
    "reads a price into millionths, the scale bidAuthority's bands use",
)
def _():
    replace("lib/v2/bidCommit.ts", "const SCALE = 6;", "const SCALE = 0;")


# ---------------------------------------------------------------- review focus 4
@mutation(
    "REVIEW FOCUS 4: a dismissed wallet prompt is not caught",
    "reports a dismissed prompt as a refusal rather than throwing",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "  try {\n    return await deriveSecret(args);\n  } catch (e) {",
        "  if (false) {\n    return await deriveSecret(args);\n  }\n  return await deriveSecret(args);\n  {\n    const e = new Error();",
    )


# ---------------------------------------------------------------- the permit choice
@mutation(
    "a Safe is asked for a permit signature it cannot give",
    "does not ask a Safe for a permit signature, because it cannot give one",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        '  if (input.kind === "contract") return { functionName: "commitBid", permit: false };\n',
        "",
    )


# ---------------------------------------------------------------- the binding record
@mutation(
    "a root no version published is recorded anyway",
    "refuses a root no version of this tender ever published",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "  if (!input.publishedRoots.some((r) => r.toLowerCase() === root)) {",
        "  if (false) {",
    )


@mutation(
    "terms nobody wrote are recorded as accepted",
    "refuses terms that are not the terms this tender states",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "  if (input.presentedTermsHash.toLowerCase() !== input.expectedTermsHash.toLowerCase()) {",
        "  if (false) {",
    )


# ---------------------------------------------------------------- the split
@mutation(
    "THE SPLIT: a bidder address the organisation holds no live link for is treated as linked",
    "refuses a bidder address the acting organisation holds no live link for",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        '  const linked = input.kind === "eoa" || input.kind === "contract";\n',
        "  const linked = true;\n",
    )
    replace(
        "lib/v2/bidCommit.ts",
        "    bidderWalletKind: input.kind,\n",
        '    bidderWalletKind: "eoa",\n',
    )


@mutation(
    "THE SPLIT: a colleague's company Safe reads as unlinked, as the old surface had it",
    "accepts a company Safe a colleague linked, and warns rather than refusing",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "    bidderWalletKind: input.kind,\n",
        '    bidderWalletKind: input.kind === "contract" ? "unlinked" : input.kind,\n',
    )


@mutation(
    "THE SPLIT: no verdict about the wallet counts as a pass",
    "treats no verdict about the wallet as a refusal and not as a pass",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "  return verdict?.can === true;\n",
        "  return verdict === null || verdict.can;\n",
    )


@mutation(
    "THE SPLIT: the server half is allowed to decide a wallet refusal too",
    "never returns a refusal that is about the bidder's wallet",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        '  bidderWalletKind: "eoa",\n  authority: { may: true },\n};',
        '  bidderWalletKind: "unlinked",\n  authority: { may: true },\n};',
    )


@mutation(
    "THE SPLIT: the client stops asking whether the wallet permits the bid",
    "does not offer the transaction except behind mayOfferTransaction",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "    bidderPermits(bidderVerdict) &&\n",
        "",
    )


@mutation(
    "THE SPLIT: the page reaches for the signed-in user's own wallets again",
    "hands bidAuthority every nomination row and a clock it did not read itself",
)
def _():
    replace(
        "app/app/[org]/requests/[id]/bid/page.tsx",
        "    relatedToRequest(userId, orgId, id),\n",
        "    relatedToRequest(userId, orgId, id),\n    listMemberWallets(userId, orgId),\n",
    )


# ---------------------------------------------------------------- the page's sentences
@mutation(
    "the page writes its own refusal instead of rendering eligibility's",
    "renders the eligibility sentence rather than building its own",
)
def _():
    replace(
        "app/app/[org]/requests/[id]/bid/page.tsx",
        "            {verdict.say}\n",
        "            This is your own company's tender, and a buyer cannot bid on its own tender.\n",
    )


@mutation(
    "REVIEW FOCUS 5: the proposal action is handed down unbound",
    "binds the proposal action's tender id from the route and never from the form",
)
def _():
    replace(
        "app/app/[org]/requests/[id]/bid/page.tsx",
        "attachProposalAction.bind(null, request.id)",
        "attachProposalAction.bind(null, String(request.title))",
    )


# ---------------------------------------------------------------- order, by moving code
@mutation(
    "MOVE: the download is offered after the transaction is built",
    "saves the bid and offers the file before the transaction exists",
)
def _():
    # Moved to after `record()` and not to after the first render branch, because inserting a
    # block comment directly after a line ending in `{` makes the suite's own comment stripper
    # over-reach past it — which would hide the mutation rather than catch it.
    move_block(
        "components/workspace/CommitBid.tsx",
        "  /**\n   * The second recovery of the salt, and the gate the transaction is behind.",
        "  async function send() {",
        '    setMessage(undefined);\n    setStage("done");\n  }',
    )


@mutation(
    "MOVE: the binding is recorded before the receipt is waited for",
    "records what the bid answered after the transaction, and retries only the record",
)
def _():
    move_block(
        "components/workspace/CommitBid.tsx",
        "  /**\n   * Step six, after the chain.",
        "  if (stage === \"done\" && committed) {",
        "  async function send() {",
    )


# ---------------------------------------------------------------- the request page link
@mutation(
    "the request page offers the bid link to the owner instead",
    "offers the link on the request page to a participant and not to the owner",
)
def _():
    replace(
        "app/app/[org]/requests/[id]/page.tsx",
        "          {!isOwner && chainLinks.length > 0 && (",
        "          {isOwner && chainLinks.length > 0 && (",
    )


# ================================================================ FIX ROUND 1
# Every finding in the round that changed behaviour, and the three the plan names specifically:
# F1's preimage invariant, F6's revoked-link fold, F7's routing AT THE SHIPPED CALL SITE.


# ---------------------------------------------------------------- F1 (critical): the preimage
@mutation(
    "F1 (CRITICAL): the commitment stops being pinned to the address it was sealed for",
    "refuses a commitment sealed by one account and committed from another",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "  if (saved.bidder.toLowerCase() !== now.bidder.toLowerCase()) return false;\n",
        "",
    )


@mutation(
    "F1: the commitment stops being pinned to the price it was sealed at",
    "refuses a commitment sealed at a price the bidder has since retyped",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "  if (saved.price !== now.priceUnits.toString()) return false;\n",
        "",
    )


@mutation(
    "F1: a null saved bid counts as a match, so a sealed bid with no commitment transacts",
    "treats no saved bid as no match at all",
)
def _():
    replace("lib/v2/bidCommit.ts", "  if (saved === null) return false;\n", "  if (saved === null) return true;\n")


@mutation(
    "F1 AT THE SHIPPED CALL SITE: the gate stops asking whether the seal is for this bid",
    "pins the commitment to its preimage in the gate and again in send",
)
def _():
    replace("components/workspace/CommitBid.tsx", "    sealIsForThisBid &&\n", "")


@mutation(
    "F1: send() trusts the disabled button instead of re-asserting the invariant itself",
    "pins the commitment to its preimage in the gate and again in send",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        """    if (
      sealed &&
      !sealMatches(saved, {
        registry,
        chainId,
        rfqId,
        bidder: address,
        priceUnits,
        deliverySeconds,
        proposalHash,
      })
    ) {
      setMessage(SEAL_MISMATCH_SAY);
      setStage("failed");
      return;
    }
""",
        "",
    )


@mutation(
    "THE MINOR THAT IS THE GATE: send() no longer re-asserts mayOfferTransaction",
    "pins the commitment to its preimage in the gate and again in send",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "    if (!mayOfferTransaction(mode, progress)) return;\n",
        "",
    )


@mutation(
    "F1: an account switch leaves the previous account's seal and open gate on screen",
    "drops the seal and the download when the connected account changes",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "    setSaved(null);\n    setFileDownloaded(false);\n    if (!address) return;\n",
        "    if (!address) return;\n",
    )


@mutation(
    "the minor beside F1: two fast account switches may resolve out of order",
    "drops the seal and the download when the connected account changes",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "    if (token !== askToken.current) return;\n",
        "",
    )


# ---------------------------------------------------------------- F2: the inputs behind a seal
@mutation(
    "F2: the price stays editable behind a commitment that hides a different figure",
    "freezes the price and the delivery once a commitment exists, and shows what was sealed",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        '                    placeholder="12.500000"\n                    disabled={saved !== null}\n',
        '                    placeholder="12.500000"\n',
    )


# ---------------------------------------------------------------- F3: the panel after the deposit
@mutation(
    "F3: the recording's rejection lands in the catch that says nothing was committed",
    "records what the bid answered outside the catch that reports nothing was committed",
)
def _():
    # THE REMOVAL FIRST, AND SCOPED TO `send()`'S OWN TEXT. Two things made the old form wrong.
    # Its anchor was positional — `await record(txHash);` followed by `/** An allowance for the
    # deposit` — and the branch fix inserted `recheck()` between the two, which also ends in
    # `await record(txHash);`. The anchor then matched RECHECK'S call, exactly once, so the count
    # check saw nothing wrong and the mutation silently removed the wrong recording: F3 came back
    # green while a test for an unrelated rule went red. And the insertion below has to come
    # SECOND, because `str.count` counts substrings: the six-space line it adds contains the
    # four-space one, so counting after it would see two calls where there is one.
    body = read("components/workspace/CommitBid.tsx")
    i = body.index("  async function send() {")
    j = body.index("  async function recheck(", i)
    send = body[i:j]
    if send.count("\n    await record(txHash);\n") != 1:
        print("  !! send() does not contain exactly one `await record(txHash);`")
        sys.exit(2)
    replace(
        "components/workspace/CommitBid.tsx",
        send,
        send.replace("\n    await record(txHash);\n", "\n"),
    )
    replace(
        "components/workspace/CommitBid.tsx",
        "      setCommitted({ txHash });\n    } catch (e) {",
        "      setCommitted({ txHash });\n      await record(txHash);\n    } catch (e) {",
    )


@mutation(
    "F4: raw driver text goes back on the bidder's screen",
    "shows the layer's own sentence unless the database said something it meant for a reader",
)
def _():
    replace(
        "app/app/[org]/requests/[id]/bid/actions.ts",
        "e instanceof BidBindingError ? e.message",
        "e instanceof Error ? e.message",
    )


# ---------------------------------------------------------------- F5: the fee inside the terms
@mutation(
    "F5: a platform fee that could not be read is called zero again, inside the accepted terms",
    "refuses the tender when the platform fee cannot be read, rather than calling it zero",
)
def _():
    replace(
        "lib/v2/bidTender.ts",
        """      publicClient.readContract({
        address: contracts.AgenticCommerce,
        abi: AgenticCommerceAbi,
        functionName: "platformFeeBP",
      }),
""",
        "      getPlatformFeeBps(),\n",
    )


# ---------------------------------------------------------------- F6: the revoked-link fold
@mutation(
    "F6: a nomination whose WALLET LINK was revoked counts as live again",
    "ends a nomination whose wallet link was revoked, even though the nomination was not",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "    const ended = r.revoked_at ?? r.link_revoked_at;\n",
        "    const ended = r.revoked_at;\n",
    )


@mutation(
    "F6: a nomination attached to another chain's link authorises a bid here",
    "does not let a nomination on another chain's link authorise a bid here",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "      revokedAt: onThisChain ? ended : (ended ?? r.created_at),\n",
        "      revokedAt: ended,\n",
    )


@mutation(
    "F6: the off-chain nomination is DROPPED rather than ended, which reopens the company",
    "keeps every row, so a lapsed sole nomination never reads as nobody opted in",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "  return rows.map((r) => {\n",
        '  return rows\n    .filter((r) => r.chain_namespace === "eip155" && r.chain_id === CHAIN_ID)\n    .map((r) => {\n',
    )


# ---------------------------------------------------------------- F7: the routing that ships
@mutation(
    "F7 AT THE SHIPPED CALL SITE: a Safe is routed to the permit signature it cannot produce",
    "routes the deposit through commitFunctionFor rather than branching on the wallet again",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        '      } else if (route.functionName === "commitBid") {',
        "      } else if (false) {",
    )


@mutation(
    "F7: the component decides the routing inline again instead of asking commitFunctionFor",
    "routes the deposit through commitFunctionFor rather than branching on the wallet again",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "  const route = commitFunctionFor({ mode, kind });\n",
        '  const route = { functionName: sealed ? "commitBidWithPermit" : "placeOpenBid", permit: sealed };\n',
    )


# ---------------------------------------------------------------- F8: which instant the clock starts
@mutation(
    "F8: the clock is started at mount again, before the server's answer existed",
    "starts the clock when the wallet answer landed and not when the page was opened",
)
def _():
    replace("components/workspace/CommitBid.tsx", "    setAnsweredAt(Date.now());\n", "")


@mutation(
    "F8: the device's clock set backwards winds the server's instant back with it",
    "never runs backwards when the device's clock is set back mid-bid",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "  return new Date(answer.nowMs + Math.max(0, clientNow - answer.answeredAt));\n",
        "  return new Date(answer.nowMs + (clientNow - answer.answeredAt));\n",
    )


# ---------------------------------------------------------------- F9: the download under the gate
@mutation(
    "F9: the anchor is clicked while still detached from the document",
    "puts the anchor in the document before clicking it",
)
def _():
    replace(
        "lib/bidStore.ts",
        '  a.style.display = "none";\n  document.body.appendChild(a);\n',
        "",
    )


@mutation(
    "F9: the object url is revoked on the line after the click again",
    "does not revoke the object url on the line after the click",
)
def _():
    replace(
        "lib/bidStore.ts",
        "    setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);\n",
        "    URL.revokeObjectURL(url);\n",
    )


@mutation(
    "F9: downloadBid swallows a failed click and reports nothing",
    "throws rather than reporting a download that did not happen",
)
def _():
    replace(
        "lib/bidStore.ts",
        "  try {\n    a.click();\n  } finally {",
        "  try {\n    a.click();\n  } catch {\n    // swallowed\n  } finally {",
    )


# REPOINTED BY TASK 7. The receipt and the reveal file became one artifact, which gave the three
# places that write it one body to share, so the `try` this mutation removes moved out of `take()`
# and into `writeReceipt()`. The rule and the expected red test are unchanged.
@mutation(
    "F9 AT THE GATE: a download that threw opens the gate anyway",
    "keeps the gate shut when the download throws",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        """    try {
      downloadBid(bidReceipt({ bid, registry, ...answered }));
      return null;
    } catch (e) {
      console.error("the reveal file was not downloaded", e);
      return DOWNLOAD_FAILED_SAY;
    }
""",
        "    downloadBid(bidReceipt({ bid, registry, ...answered }));\n    return null;\n",
    )


# ---------------------------------------------------------------- F10: the record already held
@mutation(
    "F10: nothing reads the bid this browser already holds before offering to seal another",
    "reads the bid this browser already holds before offering to seal another",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "    setExisting(loadBid(chainId, rfqId, address));\n",
        "    setExisting(null);\n",
    )


# ---------------------------------------------------------------- the minor that was a false claim
@mutation(
    "the Safe warning claims the downloaded file is the only copy of the secret anywhere again",
    "WARNS that a Safe's secret cannot be regenerated, and does not refuse",
)
def _():
    replace(
        "lib/v2/bidEligibility.ts",
        "so the only copies of it are this browser's own record and the file you download — and the browser's copy dies with the browser, so the file is the only copy that outlives this device.",
        "so the file you download is the only copy of it anywhere.",
    )


# ================================================================ FIX ROUND 2
# G1 (the window between the click and the confirm), G2 (the lock the fix introduced), and the
# tripwires G3 and G4 named, each re-run against the mutation it is supposed to catch.


# ---------------------------------------------------------------- G1: the write's own account
@mutation(
    "G1 (CRITICAL): the sealed bid's commitment is sent from whichever account is active at confirm",
    "pins every chain write to the address the bid was sealed for",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        """          args: [BigInt(rfqId), commitment, permit.deadline, permit.v, permit.r, permit.s],
          chainId: chainId as never,
          account: address,
""",
        """          args: [BigInt(rfqId), commitment, permit.deadline, permit.v, permit.r, permit.s],
          chainId: chainId as never,
""",
    )


@mutation(
    "G1: the approval floats to the active account, which blocks the bid rather than losing it",
    "pins every chain write to the address the bid was sealed for",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        """      args: [registry, depositUnits],
      chainId: chainId as never,
      account: address,
""",
        """      args: [registry, depositUnits],
      chainId: chainId as never,
""",
    )


# ---------------------------------------------------------------- G2: the way out, and its close
@mutation(
    "G2: discarding a seal is possible after the commitment was sent, which destroys a recovery",
    "offers a way out of a seal at the wrong price, and takes it away once the bid is on chain",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "  function discardSeal() {\n    if (committed || sent) return;\n",
        "  function discardSeal() {\n",
    )


@mutation(
    "G2: the control is still drawn after the commitment was sent",
    "offers a way out of a seal at the wrong price, and takes it away once the bid is on chain",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "                  {committed === undefined && sent === undefined ? (",
        "                  {true ? (",
    )


@mutation(
    "G2: discarding the seal leaves the download gate open on a bid that no longer exists",
    "offers a way out of a seal at the wrong price, and takes it away once the bid is on chain",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "    if (committed || sent) return;\n    setSaved(null);\n    setFileDownloaded(false);\n",
        "    if (committed) return;\n    setSaved(null);\n",
    )


# ---------------------------------------------------------------- G3: the tripwires that could not fail
@mutation(
    "G3: the panel stops rendering EXISTING_SEAL_SAY and writes its own sentence instead",
    "reads the bid this browser already holds before offering to seal another",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "{EXISTING_SEAL_SAY}",
        "This browser already holds a bid for this tender.",
    )


@mutation(
    "G3: an unreachable recording reports a transaction error instead of its own sentence",
    "records what the bid answered outside the catch that reports nothing was committed",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "      setMessage(RECORD_UNREACHABLE_SAY);\n",
        "      setMessage(describeTxError(e));\n",
    )


# ---------------------------------------------------------------- G4: the action must CALL the mapping
@mutation(
    "G4: the row mapping is re-inlined in the action, so neither fold happens on the shipped path",
    "is what the server action maps its rows with, rather than a second copy of the folds",
)
def _():
    replace(
        "app/app/[org]/requests/[id]/bid/actions.ts",
        "  const nominated: BidSigner[] = bidSignersFrom(signers);\n",
        """  const nominated: BidSigner[] = signers.map((s) => ({
    scope: s.approval_scope,
    minAmount: s.min_amount,
    maxAmount: s.max_amount,
    currency: s.currency,
    address: s.address,
    revokedAt: s.revoked_at,
    expiresAt: s.expires_at,
  }));
""",
    )


# ---------------------------------------------------------------- G5: the other three preimage fields
@mutation(
    "G5: the commitment is no longer pinned to the chain it was sealed on",
    "refuses a commitment sealed on another chain or for another tender",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "  if (saved.chainId !== now.chainId) return false;\n",
        "",
    )


@mutation(
    "G5: the registry is not compared, because the preimage is not recomputed",
    "refuses a commitment sealed against another registry",
)
def _():
    replace(
        "lib/v2/bidCommit.ts",
        "    return recomputed.toLowerCase() === saved.commitHash.toLowerCase();\n",
        "    return recomputed.length > 0;\n",
    )


@mutation(
    "G5: a record no preimage can be computed from throws out of the gate instead of failing it",
    "refuses a record with a salt no preimage could be computed from, rather than throwing",
)
def _():
    body = io.open(os.path.join(WEB, "lib/v2/bidCommit.ts"), encoding="utf8").read()
    i = body.index("  } catch {\n")
    j = body.index("    return false;\n  }\n", i) + len("    return false;\n  }\n")
    replace("lib/v2/bidCommit.ts", body[i:j], "  } catch (e) {\n    throw e;\n  }\n")


# -------------------------------------------- G7: `sent` is the fact the G2 guards actually need
# The two G2 mutations above hold the GUARDS. Neither can see whether `sent` is true when the guard
# runs: both pass with `setSent` deleted, because `committed` alone still refuses them in the only
# state their tests construct. This one holds the fact itself.
@mutation(
    "G7: the hash is held only after the receipt, so `sent` is false in the window it exists for",
    "offers a way out of a seal at the wrong price, and takes it away once the bid is on chain",
)
def _():
    # Deleting the pre-receipt `setSent` leaves `sent` undefined for exactly as long as the receipt
    # wait runs, which is the whole window the guard above was added for.
    body = io.open(
        os.path.join(WEB, "components/workspace/CommitBid.tsx"), encoding="utf8"
    ).read()
    # Repointed by the branch fix: the receipt read is now its own try, so the line that used to
    # end this block is gone. The block deleted is the same one — the pre-receipt `setSent`.
    i = body.index("      // Before the wait, because from here on a commitment exists")
    j = body.index("      // THE RECEIPT READ IS ITS OWN TRY", i)
    replace("components/workspace/CommitBid.tsx", body[i:j], "")


# ================================================================ the reveal surface
# One mutation per load-bearing decision in `lib/v2/bidReveal.ts`, `components/workspace/
# RevealBid.tsx` and the reveal branch of the bid page. The question each one asks is the question
# the harness exists for: would the suite notice if this rule were simply not there? A reveal is
# where a correct, paid-for, correctly sealed bid can still be lost, because `revealBid` recomputes
# the commitment over `msg.sender` and `RFQRegistry` has no path that returns the deposit of a bid
# that was never revealed.


@mutation(
    "THE ORACLE: a candidate is admitted without comparing it to the chain's commitment",
    "re-derives the secret and checks it against the on-chain commitment before revealing",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    return same(recomputed, chain.commitHash);\n",
        "    return recomputed.length > 0;\n",
    )


@mutation(
    "a candidate no preimage can be computed from throws out of the surface instead of failing",
    "fails the check instead of throwing out of the surface offering it",
)
def _():
    body = read("lib/v2/bidReveal.ts")
    i = body.index("  } catch {\n    // A candidate no preimage")
    j = body.index("    return false;\n  }\n", i) + len("    return false;\n  }\n")
    replace("lib/v2/bidReveal.ts", body[i:j], "  } catch (e) {\n    throw e;\n  }\n")


@mutation(
    "this browser's own record is trusted on its origin rather than on the recompute",
    "re-derives the secret and checks it against the on-chain commitment before revealing",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    if (revealable(record, chain)) {\n",
        "    if (true) {\n",
    )


@mutation(
    "a re-derived salt is trusted on faith, which RFC 6979 does not guarantee",
    "falls back to the uploaded file when the re-derived secret does not match",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    if (revealable(derived, chain)) {\n",
        "    if (true) {\n",
    )


@mutation(
    "an uploaded file is trusted because it is a file",
    "refuses a file whose commitment does not match the chain, rather than sending a doomed reveal",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    if (revealable(file, chain)) {\n",
        "    if (true) {\n",
    )


@mutation(
    "a Safe's random secret is offered a re-derivation nobody can perform",
    "offers only the file for a bid whose secret was random",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    record !== null && record.saltSource === "signature" && record.derivedBy !== null;\n',
        "    record !== null && record.derivedBy !== null;\n",
    )


@mutation(
    "a record that names no deriver is offered a signature anyway",
    "names the address that derived the secret, so the right colleague signs",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    record !== null && record.saltSource === "signature" && record.derivedBy !== null;\n',
        '    record !== null && record.saltSource === "signature";\n',
    )


@mutation(
    "mayRederive ignores the recorded source and believes any address beside it",
    "offers only the file for a bid whose secret was random",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  if (record.saltSource !== "signature") return { may: false, because: "no-signature-recovery" };\n',
        "",
    )


@mutation(
    "THE ORDER: the uploaded file is tried before this browser's own record",
    "tries the record, then a re-derivation, then the file",
)
def _():
    move_block(
        "lib/v2/bidReveal.ts",
        "  if (file !== null) {\n",
        "  // A signature that has not been tried yet is the next thing to offer",
        "  const { record, derived, file } = input.candidates;",
    )


@mutation(
    "THE SENDER: the reveal is offered to an account the commitment does not name",
    "sends from the address the bid was committed from and refuses every other",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  if (!same(connected, secret.bidder)) return { may: false, say: NOT_THE_BIDDER_SAY };\n",
        "",
    )


@mutation(
    "the reveal is offered with no wallet connected at all",
    "sends from the address the bid was committed from and refuses every other",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  if (connected === null) return { may: false, say: CONNECT_TO_REVEAL_SAY };\n",
        "",
    )


@mutation(
    "THE FAILED READ: a chain that would not answer is reported as an empty commitment",
    "offers nothing and says the chain would not answer, rather than proceeding",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  if (!read.ok) return { reveal: false, say: REVEAL_UNREADABLE_SAY };\n",
        "  if (!read.ok) return { reveal: false, say: NO_COMMITMENT_SAY };\n",
    )


@mutation(
    "a bid that is already revealed is offered a second reveal",
    "treats an already-revealed bid as done, and offers no second reveal",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  if (read.revealed) return { reveal: false, say: ALREADY_REVEALED_SAY };\n",
        "",
    )


@mutation(
    "an empty commitment is treated as a live one",
    "says there is nothing to reveal when the commitment is empty",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  if (ZERO_COMMITMENT.test(read.commitHash)) return { reveal: false, say: NO_COMMITMENT_SAY };\n",
        "",
    )


@mutation(
    "THE SUBJECT: an uploaded file outranks the bidder's own record and redirects the whole surface",
    "lets this browser's own record outrank an uploaded file, always",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  if (candidates.ownRecord !== null) return { subject: candidates.ownRecord.bidder, from: "record" };\n',
        "",
    )


@mutation(
    "THE FILE: a price written as a JSON number is accepted, after JSON.parse has rounded it",
    "refuses a price written as a number, which JSON could already have rounded",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  if (typeof f.price !== "string" || !DECIMAL_UNITS.test(f.price)) {\n',
        "  if (false) {\n",
    )


@mutation(
    "THE FILE: a file written before saltSource existed is refused rather than read as random",
    "treats a file that predates saltSource as random rather than refusing it",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  if (f.saltSource !== undefined && f.saltSource !== null) {\n",
        "  if (true) {\n",
    )


@mutation(
    "THE FILE: a corrupt saltSource is carried through instead of refused",
    "refuses a file missing or malformed in any field the commitment is computed from",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    if (f.saltSource !== "signature" && f.saltSource !== "random") {\n',
        "    if (false) {\n",
    )


@mutation(
    "the signature is asked for under an arrangement no record this application writes ever has",
    "signs the message this bid's own scope, and replaces only the salt",
)
def _():
    replace("lib/v2/bidReveal.ts", '    kind: "eoa",\n', '    kind: "contract",\n')


@mutation(
    "THE PHASE: a refusal that is not about the phase is answered with a reveal",
    "offers no reveal to a buyer on its own tender or a company that never registered",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  if (verdict.because !== "phase") return false;\n',
        "",
    )


@mutation(
    "THE PHASE: a reveal is offered in any phase at all",
    "offers no reveal in a phase that is not the reveal phase, and none while bidding is open",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  return facts.phase === "Reveal";\n',
        "  return true;\n",
    )


@mutation(
    "THE PHASE: an open bid, whose price was never hidden, is offered a reveal",
    "offers no reveal for an open bid, which carried its price in the clear",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  if (facts.bidMode !== "sealed") return false;\n',
        "",
    )


# ---------------------------------------------------------------- the shipped surface
@mutation(
    "G1 ON THE REVEAL: the write is not pinned, so a mid-flight account switch changes msg.sender",
    "pins the reveal to the address the commitment names, not to whichever is active",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "        account: sending.bidder,\n",
        "",
    )


@mutation(
    "the sender is assumed rather than re-asserted in the call that spends the gas",
    "re-asserts the sender, and re-asks the chain, inside the call that sends the reveal",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "    const sending = mayRevealFrom(chosen.secret, address ?? null);\n",
        "    const sending = { may: true as const, bidder: chosen.secret.bidder };\n",
    )


@mutation(
    "THE GATE: the transaction is offered without asking who may send it",
    "never offers a control that cannot work in the state that offers it",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    if (f.sender?.may === true) {\n",
        "    if (true) {\n",
    )


@mutation(
    "the component reports a failed chain read as an empty commitment",
    "treats a chain read that failed as an answer of its own, not as an empty commitment",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "      setChainBid({ ok: false });\n",
        '      setChainBid({ ok: true, commitHash: `0x${"00".repeat(32)}`, revealed: false });\n',
    )


@mutation(
    "the uploaded file is parsed in the component instead of through the tested parser",
    "decides nothing itself: every layer's answer is asked for and none is restated",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "    const parsed = readRevealFile(chosen ? await chosen.text() : null);\n",
        "    const parsed = { ok: true as const, secret: JSON.parse(await chosen.text()) };\n",
    )


@mutation(
    "THE PAGE: the reveal phase falls through to the generic refusal and the reveal is never offered",
    "renders the reveal from the page's verdict and writes no refusal of its own",
)
def _():
    body = read("app/app/[org]/requests/[id]/bid/page.tsx")
    i = body.index("    if (revealOffered(verdict, facts)) {")
    j = body.index("    return (\n      <>", i)
    replace("app/app/[org]/requests/[id]/bid/page.tsx", body[i:j], "")



# ================================================================ the reveal surface, fix round 1
# Review hand-applied six mutations to the first draft and measured every one of them GREEN: the
# component's wiring of the chain's commitment into `revealPlan`, the address `getBid` is asked
# about, and the whole of the re-derivation composition had no evidence at all. These are those
# mutations, plus the ones for the behaviour the round changed.


@mutation(
    "THE ORACLE AT THE WIRING: the component judges candidates against the record's own hash",
    "feeds revealPlan the chain's commitment and never a candidate's own",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "          commitHash: sealedCommitment,\n",
        "          commitHash: record?.commitHash ?? sealedCommitment,\n",
    )


@mutation(
    "THE SUBJECT AT THE WIRING: getBid is asked about whichever wallet is connected",
    "reads getBid about the subject rather than about whichever wallet is connected",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "        args: [BigInt(rfqId), subject],\n",
        "        args: [BigInt(rfqId), (address ?? subject) as Hex],\n",
    )


@mutation(
    "the record kept is whatever storage answered, not the record for this subject",
    "keeps only a record that really belongs to the address it was loaded for",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  return same(loaded.bidder, subject) ? loaded : null;\n",
        "  return loaded;\n",
    )


@mutation(
    "the component stops asking whether the record belongs to the subject",
    "loads this browser's record for the connected wallet, not for the subject it derived",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "    const own = address ? recordForSubject(loadBid(chainId, rfqId, address), address) : null;\n",
        "    const own = address ? loadBid(chainId, rfqId, address) : null;\n",
    )


@mutation(
    "a re-derivation survives a change of subject and is judged against another bid's commitment",
    "loads this browser's record for the connected wallet, not for the subject it derived",
)
def _():
    # Bounded by the dependency list, because `dropFile` clears the derivation too now and an
    # unqualified anchor matches both. The harness refused the ambiguity rather than guessing.
    replace(
        "components/workspace/RevealBid.tsx",
        "    setDerived(null);\n  }, [address, file, chainId, rfqId]);\n",
        "  }, [address, file, chainId, rfqId]);\n",
    )


# ---------------------------------------------------------------- the re-derivation composition
@mutation(
    "the signature is asked for over another bid's scope, so it derives a different salt",
    "signs the message this bid's own scope, and replaces only the salt",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    // The record's own scope, because that is what the message was signed over at commit time.\n    chainId: record.chainId,\n",
        "    chainId: 1,\n",
    )


@mutation(
    "the signature is asked of the bidder rather than of the address the record names",
    "refuses a record whose named deriver is not the bidding address",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    signer: offer.derivedBy,\n",
        "    signer: record.bidder,\n",
    )


@mutation(
    "the re-derived salt is not put into the candidate at all",
    "signs the message this bid's own scope, and replaces only the salt",
)
def _():
    replace("lib/v2/bidReveal.ts", "      salt: again.salt,\n", "      salt: record.salt,\n")


@mutation(
    "the candidate is spread from the record, so storage's own commitHash rides along at runtime",
    "builds the candidate from the record's fields rather than spreading what storage held",
)
def _():
    body = read("lib/v2/bidReveal.ts")
    i = body.index("    candidate: {\n")
    j = body.index("    },\n  };\n}", i) + len("    },\n")
    replace(
        "lib/v2/bidReveal.ts",
        body[i:j],
        "    candidate: { ...record, salt: again.salt },\n",
    )


@mutation(
    "a wallet prompt the bidder dismissed rejects out of the re-derivation",
    "reports a wallet prompt the bidder dismissed as a refusal rather than throwing",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  const again = await deriveSecretOrRefusal({\n",
        "  const again = await deriveSecret({\n",
    )
    replace(
        "lib/v2/bidReveal.ts",
        'import { deriveSecretOrRefusal } from "@/lib/v2/bidCommit";\n',
        'import { deriveSecret } from "@/lib/v2/bidSecret";\n',
    )


# ---------------------------------------------------------------- the transaction that exists
@mutation(
    "G7's SHAPE: a receipt that could not be read is recorded as a wallet that refused",
    "tells a wallet that refused apart from a receipt it could not read",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        '      setAttempt({ phase: "unconfirmed", tx: txHash });\n',
        '      setAttempt({ phase: "refused", say: describeTxError(e) });\n',
    )


@mutation(
    "\"Nothing was revealed.\" is printed over a reveal whose hash this page already holds",
    "says nothing was revealed only where no transaction exists at all",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        """      return anySent(ledger) || attempt.by === "file"
        ? [...earlier, ...spent, { tone: "warn", say: attempt.say }]
        : [{ tone: "warn", say: NOTHING_REVEALED_SAY }, { tone: "warn", say: attempt.say }];
""",
        """      return [{ tone: "warn", say: NOTHING_REVEALED_SAY }, { tone: "warn", say: attempt.say }];
""",
    )


# ---------------------------------------------------------------- no branch is a dead end
@mutation(
    "an uploaded file that named the wrong bid cannot be removed without reloading the page",
    "keeps an uploaded file removable from every state that could be about the wrong bid",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    if (!f.fileLoaded) return;\n    offers.push("remove-the-file");\n',
        "    return;\n",
    )


@mutation(
    "the surface does not say that the uploaded file chose the bid being read",
    "lets a file name the bid only when this browser holds no record, and says that it did",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    if (f.subjectFrom === "file") into.unshift({ tone: "warn", say: FILE_NAMES_SUBJECT_SAY });\n',
        "",
    )


# ---------------------------------------------------------------- the sentences this surface owns
@mutation(
    "no file chosen returns silently instead of saying so",
    "says, in its own sentence, that no file was chosen at all",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  if (text === null) return { ok: false, say: NO_FILE_CHOSEN_SAY };\n",
        '  if (text === null) return { ok: false, say: FILE_NOT_JSON_SAY };\n',
    )


@mutation(
    "the panel stops telling an unconnected bidder why an address is what decides",
    "covers a state space worth calling one, and answers for every state in it",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '      says: onlyOnce([...says, { tone: "note", say: CONNECT_TO_LOOK_SAY }]),\n',
        "      says: onlyOnce(says),\n",
    )


@mutation(
    "the delivery time on the confirmation line is rounded to whole days again",
    "states the price and the delivery time exactly",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    secret.deliverySeconds % 86_400 === 0\n",
        "    true\n",
    )



# ================================================================ the reveal surface, fix round 2
# Round 1 fixed finding 2 by holding the wallet's hash before the receipt wait, and then gated the
# button on `sent === undefined` — which latched the button off while the chain still reported the
# bid as sealed, and the round's own gate test asserted that mechanism and held the latch in place.
# These mutations are pointed at the RULE instead: whether a reveal is still worth sending is a
# question about the chain.


@mutation(
    "THE LATCH, BACK: the panel counts what this tab has sent instead of asking the chain",
    "offers the reveal again after a failed attempt, because the chain still says sealed",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    if (f.sender?.may === true) {\n",
        "    if (f.sender?.may === true && f.unaccountedTx === null) {\n",
    )


@mutation(
    "the panel stops asking the chain whether there is still a sealed commitment",
    "never offers a control that cannot work in the state that offers it",
)
def _():
    replace("lib/v2/bidReveal.ts", "  if (!f.target.reveal) {\n", "  if (false) {\n")


@mutation(
    "the chain's `revealed` flag stops deciding whether there is anything to open",
    "feeds revealPlan the chain's commitment and never a candidate's own",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "  const sealedCommitment = target !== null && target.reveal ? target.commitHash : null;\n",
        "  const sealedCommitment = target !== null ? (target as { commitHash: Hex }).commitHash : null;\n",
    )


@mutation(
    "a bidder whose earlier attempt is unaccounted for is not told so",
    "never says nothing was revealed over a transaction that exists",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '      : [{ tone: "warn", say: EARLIER_ATTEMPT_SAY }];\n',
        "      : [];\n",
    )


# ---------------------------------------------------------------- the three transaction outcomes
@mutation(
    "a receipt that REVERTED is reported as a receipt that could not be read",
    "does not call a reverted transaction's fate unknown",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '      return [...earlier, { tone: "warn", say: REVEAL_REVERTED_SAY }];\n',
        '      return [...earlier, { tone: "warn", say: REVEAL_UNCONFIRMED_SAY }];\n',
    )


@mutation(
    "the receipt's status is not read at all, so a revert is reported as a success",
    "tells a wallet that refused apart from a receipt it could not read",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        '    noteLedger(noteReverted(sentLedger, txHash));\n    setAttempt({ phase: "reverted", tx: txHash });\n',
        '    noteLedger(noteConfirmed(sentLedger, txHash));\n    setAttempt({ phase: "confirmed", tx: txHash });\n',
    )


@mutation(
    "the reverted sentence stops saying the bid is still sealed and the gas is spent",
    "does not call a reverted transaction's fate unknown",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  \"The reveal transaction was mined and reverted, so the bid is still sealed and the gas is spent.",
        '  "The reveal transaction was mined and reverted.',
    )


@mutation(
    "the success panel stops printing the sentence that says what landed",
    "covers a state space worth calling one, and answers for every state in it",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '      return [{ tone: "note", say: REVEAL_SENT_SAY }];\n',
        "      return [];\n",
    )


# ---------------------------------------------------------------- the advice must be followable
@mutation(
    "the file is offered beside a candidate that already matched, where it can never become the one used",
    "never offers a control that cannot work in the state that offers it",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '      says.push({ tone: "note", say: READY_SAY });\n',
        '      says.push({ tone: "note", say: READY_SAY });\n      offers.push("upload-a-file");\n',
    )


@mutation(
    "a revert goes quiet about why no file is asked for, instead of saying so",
    "does not call a reverted transaction's fate unknown",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '      says.push({ tone: "note", say: REVERT_NOT_A_FILE_PROBLEM_SAY });\n',
        "",
    )


@mutation(
    "dropping the file throws away the connected wallet's own record, with no path back but a reload",
    "loads this browser's record for the connected wallet, not for the subject it derived",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "  function dropFile() {\n    setFile(null);\n",
        "  function dropFile() {\n    setFile(null);\n    setOwnRecord(null);\n",
    )


# ---------------------------------------------------------------- the comparison line
@mutation(
    "the price on the line whose purpose is comparison loses its decimals",
    "states the price and the delivery time exactly",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    price = `${formatUnits(BigInt(secret.price), 6)} USDC`;\n",
        "    price = `${formatUnits(BigInt(secret.price), 0)} USDC`;\n",
    )


@mutation(
    "the surface stops saying what it is doing while it has nothing to offer yet",
    "covers a state space worth calling one, and answers for every state in it",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    says.push({ tone: "note", say: READING_COMMITMENT_SAY });\n',
        "",
    )



# ================================================================ the reveal surface, fix round 3
# Three rounds, three defects, each introduced by the previous round's fix and all the same shape: a
# sentence or a control gated on a PROXY for the state instead of on the state. The state space is
# enumerated now — `revealPanel` answers what is shown, offered and said for one state — so these
# mutations break the ENUMERATION rather than one cell of it, and the cross-product test in
# `bidReveal.test.ts` is what notices.


@mutation(
    "the chain's answer stops superseding what this page believed about its own transaction",
    "drops what it believed about its own transaction once the chain says the bid is revealed",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    const superseded = f.target.say === ALREADY_REVEALED_SAY;\n",
        "    const superseded = false;\n",
    )


@mutation(
    "a chain that would not answer is treated as having settled the question too",
    "keeps the wallet's refusal when the chain is the thing that could not be read",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    const superseded = f.target.say === ALREADY_REVEALED_SAY;\n",
        "    const superseded = true;\n",
    )


@mutation(
    "an unread receipt is called confirmed whatever the chain then says",
    "turns it into an outstanding hash when the chain still says sealed",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  return read.revealed\n    ? { phase: "confirmed", tx: attempt.tx }\n    : { phase: "unaccounted", tx: attempt.tx };\n',
        '  return { phase: "confirmed", tx: attempt.tx };\n',
    )


@mutation(
    "a chain that would not answer settles an unread receipt anyway",
    "settles nothing when the chain would not answer, rather than guessing either way",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  if (read === null || !read.ok) return attempt;\n",
        "  if (read === null) return attempt;\n  if (!read.ok) return { phase: \"unaccounted\", tx: attempt.tx };\n",
    )


@mutation(
    "a phase other than an unread receipt is re-settled by a chain read",
    "leaves every other phase alone, because there is nothing outstanding to settle",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  if (attempt.phase !== "unconfirmed") return attempt;\n',
        '  if (attempt.phase === "none") return attempt;\n',
    )


@mutation(
    "a wallet prompt is not what makes an offered control unclickable",
    "names the one reason an offered control is not clickable, and nothing else",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  return attempt.phase === "signing" || attempt.phase === "sending";\n',
        '  return attempt.phase === "signing";\n',
    )


@mutation(
    "the state where everything is in order says nothing at all",
    "covers a state space worth calling one, and answers for every state in it",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '      says.push({ tone: "note", say: READY_SAY });\n',
        "",
    )


@mutation(
    "the state that needs the file does not ask for it in words",
    "covers a state space worth calling one, and answers for every state in it",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  says.push({ tone: "note", say: ASK_FOR_THE_FILE_SAY });\n',
        "",
    )


@mutation(
    "no verdict about the sender is treated as nothing to say rather than as a refusal",
    "covers a state space worth calling one, and answers for every state in it",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    says.push({ tone: "warn", say: f.sender === null ? CONNECT_TO_REVEAL_SAY : f.sender.say });\n',
        '    if (f.sender !== null) says.push({ tone: "warn", say: f.sender.say });\n',
    )


@mutation(
    "a bidder on the wrong network cannot ask the chain what it says",
    "offers a way to ask the chain again in every state where its answer is what decides",
)
def _():
    # Moved AFTER the wrong-network return, so a bidder on the wrong chain cannot ask the chain
    # anything — which is the state the charge was about.
    replace(
        "lib/v2/bidReveal.ts",
        '  offers.push("read-the-chain-again");\n\n  if (f.wrongChain) {\n',
        "  if (f.wrongChain) {\n",
    )
    replace(
        "lib/v2/bidReveal.ts",
        '    return { hint: "wrong network", says: onlyOnce(says), offers, shows };\n  }\n',
        '    return { hint: "wrong network", says: onlyOnce(says), offers, shows };\n  }\n  offers.push("read-the-chain-again");\n',
    )


@mutation(
    "the chain is not re-asked at the last moment, so the gate acts on a minutes-old answer",
    "re-asserts the sender, and re-asks the chain, inside the call that sends the reveal",
)
def _():
    body = read("components/workspace/RevealBid.tsx")
    i = body.index("    const fresh = revealTarget((await look()) ?? { ok: false });")
    j = body.index("    let txHash: Hex;", i)
    replace("components/workspace/RevealBid.tsx", body[i:j], "")


@mutation(
    "the component picks one sentence out of the enumeration instead of rendering them all",
    "renders every sentence the enumeration gives it, and chooses none",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "      {panel.says.map((saying) => (\n",
        "      {panel.says.slice(0, 1).map((saying) => (\n",
    )


@mutation(
    "the component draws its controls from something other than what the state offers",
    "renders every sentence the enumeration gives it, and chooses none",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "    panel.offers.includes(control);\n",
        "    control !== null;\n",
    )


@mutation(
    "the component shows data a state has no business showing",
    "renders every sentence the enumeration gives it, and chooses none",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "  const shows = (datum: Parameters<typeof panel.shows.includes>[0]) => panel.shows.includes(datum);\n",
        "  const shows = (datum: Parameters<typeof panel.shows.includes>[0]) => datum !== null;\n",
    )



# ================================================================ the reveal surface, fix round 4
# Round 3 enumerated the STATES. Review found two completeness properties the enumeration did not
# have — a sentence may deny a control the same state offers, and the transitions are not enumerated
# so a change of state can drop a fact — plus the oldest standing rule traded for identity
# comparison. These mutations break the two new properties and every sentence.


# ---------------------------------------------------------------- F1: a sentence against its control
@mutation(
    "F1: the revert's explanation is appended to every reverted state, including ones offering the upload",
    "never says a thing about a control the state does not match",
)
def _():
    # Exactly the defect: the sentence emitted from a function that cannot see the offers.
    replace(
        "lib/v2/bidReveal.ts",
        '      return [...earlier, { tone: "warn", say: REVEAL_REVERTED_SAY }];\n',
        '      return [\n        ...earlier,\n        { tone: "warn", say: REVEAL_REVERTED_SAY },\n        { tone: "note", say: REVERT_NOT_A_FILE_PROBLEM_SAY },\n      ];\n',
    )


@mutation(
    "F1: a sentence naming a control is emitted by the function that cannot see the offers",
    "never lets a sentence about a control come from the function that cannot see them",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '      return [{ tone: "note", say: REVEAL_SENT_SAY }];\n',
        '      return [\n        { tone: "note", say: REVEAL_SENT_SAY },\n        { tone: "note", say: ASK_FOR_THE_FILE_SAY },\n      ];\n',
    )


@mutation(
    "F1: the file-named-subject sentence prints where there is no control to remove it",
    "never says a thing about a control the state does not match",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    if (!f.fileLoaded) return;\n    offers.push("remove-the-file");\n    if (f.subjectFrom === "file") into.unshift({ tone: "warn", say: FILE_NAMES_SUBJECT_SAY });\n',
        '    if (f.subjectFrom === "file") into.unshift({ tone: "warn", say: FILE_NAMES_SUBJECT_SAY });\n    if (!f.fileLoaded) return;\n    offers.push("remove-the-file");\n',
    )


@mutation(
    "F1: the claims table stops relating any sentence to any control",
    "relates every sentence that names a control to that control",
)
def _():
    body = read("lib/v2/bidReveal.ts")
    i = body.index("export const SENTENCE_CLAIMS")
    j = body.index("];\n", i) + len("];\n")
    replace(
        "lib/v2/bidReveal.ts",
        body[i:j],
        "export const SENTENCE_CLAIMS: ReadonlyArray<{\n  say: string;\n  requires?: ReadonlyArray<RevealControl>;\n  denies?: ReadonlyArray<RevealControl>;\n}> = [];\n",
    )


@mutation(
    "F1: the upload is offered beside a candidate that already matched, where it cannot be used",
    "never offers a control that cannot work in the state that offers it",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    if (f.attempt.phase === "reverted") {\n      says.push({ tone: "note", say: REVERT_NOT_A_FILE_PROBLEM_SAY });\n    }\n',
        '    if (f.attempt.phase === "reverted") {\n      offers.push("upload-a-file");\n    }\n',
    )


# ---------------------------------------------------------------- F2: the facts a transition drops
@mutation(
    "F2: \"nothing was revealed\" is read off the outstanding hash again, so it prints over spent gas",
    "does not say nothing was spent after a revert",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '      return anySent(ledger) || attempt.by === "file"\n',
        '      return anyUnaccounted(ledger) || attempt.by === "file"\n',
    )


@mutation(
    "F2: a revert records no durable fact, so the next activity speaks over it",
    "tells a wallet that refused apart from a receipt it could not read",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "    noteLedger(noteReverted(sentLedger, txHash));\n",
        "",
    )


@mutation(
    "F2: a reverted receipt is not recorded as gas spent",
    "never drops a fact: every write appends and none removes",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  return { ...ledger, sent: withHash(ledger.sent, tx), reverted: withHash(ledger.reverted, tx) };\n",
        "  return { ...ledger, sent: withHash(ledger.sent, tx) };\n",
    )


@mutation(
    "F2: a write drops the hashes that were already sent",
    "never drops a fact: every write appends and none removes",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    sent: withHash(ledger.sent, tx),\n    unaccounted: withHash(ledger.unaccounted, tx),\n",
        "    sent: [tx],\n    unaccounted: withHash(ledger.unaccounted, tx),\n",
    )


@mutation(
    "F2: a landed reveal is unlanded by a later note",
    "never drops a fact: every write appends and none removes",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    confirmed: ledger.confirmed ?? tx,\n",
        "    confirmed: tx,\n",
    )


@mutation(
    "F2: an outstanding hash is settled by something other than a landing",
    "settles outstanding hashes only when one has landed, and keeps them in the record",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  return { ...ledger, sent: withHash(ledger.sent, tx) };\n}\n\n/** A receipt that could not be read.",
        "  return { ...ledger, sent: withHash(ledger.sent, tx), unaccounted: [] };\n}\n\n/** A receipt that could not be read.",
    )


@mutation(
    "G7, AGAIN: the hash is held only after the receipt, so none is on screen while it is waited for",
    "tells a wallet that refused apart from a receipt it could not read",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "    const sentLedger = noteSent(bidLedger ?? emptyLedger(sending.bidder), txHash);\n    noteLedger(sentLedger);\n    let status:",
        "    let status:",
    )
    replace(
        "components/workspace/RevealBid.tsx",
        '    if (status === "success") {\n',
        "    const sentLedger = noteSent(bidLedger ?? emptyLedger(sending.bidder), txHash);\n    noteLedger(sentLedger);\n    if (status === \"success\") {\n",
    )


@mutation(
    "F5: one bid's transaction facts are carried onto another bid's panel",
    "does not carry one bid's transaction facts onto another's panel",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  return held.find((ledger) => same(ledger.subject, subject)) ?? emptyLedger(subject);\n",
        "  return held[0] ?? emptyLedger(subject);\n",
    )


# Repointed twice, not retired: the assertions about the ACTIVITY moved out of the facts test into
# one of their own when round 5 stopped keying the activity to the existence of a ledger, and the
# adjudication then moved the activity into a per-subject store, so the subject comparison this
# mutation deletes is now the store's own reader.
@mutation(
    "F5: a wallet prompt open for one bid counts as an open prompt for another",
    "keeps an activity for the bid it was started for, whether or not a hash has come back",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  return held.find((one) => same(one.subject, subject))?.attempt ?? { phase: "none" };\n',
        '  return held[0]?.attempt ?? { phase: "none" };\n',
    )


@mutation(
    "the component stops keying the facts and the activity to the bid being opened",
    "keys the transaction facts and the activity to the bid being opened",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "  const bidLedger = ledgerFor(ledgers, subject);\n  const attempt = attemptForSubject(held, subject);\n",
        "  const bidLedger = ledgers[0] ?? null;\n  const attempt = held?.attempt ?? { phase: \"none\" as const };\n",
    )


# ---------------------------------------------------------------- the second exhaustive switch
@mutation(
    "a phase that answers the panel on its own stops declaring what it offers",
    "forces a new phase to declare its controls and not only its words",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    case "unconfirmed":\n      return connected === null ? ["connect-a-wallet"] : ["read-the-chain-again"];\n',
        '    case "unconfirmed":\n      return [];\n',
    )


@mutation(
    "the panel stops asking which phases answer on their own",
    "keeps an uploaded file removable from every state that could be about the wrong bid",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  const owned = attemptOwnsThePanel(f.attempt, f.connected);\n",
        "  const owned: ReadonlyArray<RevealControl> | null = null;\n",
    )


# ---------------------------------------------------------------- F4: one sentence printed twice
@mutation(
    "F4: the panel stops saying each sentence once, so a duplicate reaches the screen",
    "never says the same sentence twice in one state",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    if (seen.has(saying.say)) return false;\n",
        "    if (false) return false;\n",
    )


@mutation(
    "F4: a failed pre-flight read is claimed as a wallet refusal rather than left to the chain",
    "tells a wallet that refused apart from a receipt it could not read",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        '      setAttempt({ phase: "none" });\n      return;\n    }\n    let txHash: Hex;\n',
        '      setAttempt({ phase: "refused", by: "wallet", say: fresh.say });\n      return;\n    }\n    let txHash: Hex;\n',
    )


# ---------------------------------------------------------------- F5: the three unmutated decisions
@mutation(
    "F5: the chain re-read no longer settles the hash whose receipt went unread",
    "wires the chain re-read to the transition that settles an unaccounted hash",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "    const settled = settleAttempt(attempt, await look());\n",
        "    const settled = attempt;\n    await look();\n",
    )


@mutation(
    "F5: removing the file leaves the activity, and its words, behind",
    "clears the activity when an uploaded file is removed, so its words go with it",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        '  function dropFile() {\n    setFile(null);\n    setAttempt({ phase: "none" });\n  }\n',
        "  function dropFile() {\n    setFile(null);\n  }\n",
    )


@mutation(
    "F5: a control stays clickable while a wallet prompt is open",
    "disables every control it offers while a wallet prompt is open",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        '            <button className="btn" type="button" disabled={busy} onClick={() => void recheck()}>\n',
        '            <button className="btn" type="button" onClick={() => void recheck()}>\n',
    )


# ---------------------------------------------------------------- F3: every sentence, reworded
# The project's oldest rule: a sentence is asserted as the literal, because an imported constant only
# ever proves the module agrees with itself. The rewrite traded it for identity comparison, and
# review found eleven of twenty-six with no literal anywhere — five of which had one before it.
# One mutation each, generated from the list rather than written out twenty-six times, so a sentence
# added to the module without a literal in the test is a mutation that comes back green.
SENTENCES = [
    "GAS_ALREADY_SPENT_SAY",
    "REVEAL_UNREADABLE_SAY",
    "NO_COMMITMENT_SAY",
    "ALREADY_REVEALED_SAY",
    "RECORD_REJECTED_SAY",
    "DERIVED_REJECTED_SAY",
    "FILE_REJECTED_SAY",
    "DERIVER_NOT_CONNECTED_SAY",
    "CONNECT_TO_REVEAL_SAY",
    "NOT_THE_BIDDER_SAY",
    "FILE_NAMES_SUBJECT_SAY",
    "DROP_FILE_SAY",
    "NO_FILE_CHOSEN_SAY",
    "FILE_NOT_JSON_SAY",
    "CONNECT_TO_LOOK_SAY",
    "READING_COMMITMENT_SAY",
    "WRONG_CHAIN_SAY",
    "SIGN_AGAIN_SAY",
    "REVEAL_SENT_SAY",
    "REVEAL_UNCONFIRMED_SAY",
    "EARLIER_ATTEMPT_SAY",
    "REVEAL_SURFACE_SAY",
    "READY_SAY",
    "ASK_FOR_THE_FILE_SAY",
    "NOTHING_REVEALED_SAY",
    "REVEAL_REVERTED_SAY",
    "REVERT_NOT_A_FILE_PROBLEM_SAY",
]


def reword(name, rel="lib/v2/bidReveal.ts"):
    """Append to the end of one sentence, through the count-checked `replace`."""
    body = read(rel)
    i = body.index(f"export const {name} =\n")
    j = body.index('";\n', i)
    replace(rel, body[i : j + 3], f'{body[i:j]} And something else entirely.";\n')


for _sentence in SENTENCES:

    @mutation(
        f"F3: {_sentence} is reworded",
        "writes out every sentence this surface can show",
    )
    def _(_name=_sentence):
        reword(_name)


@mutation(
    "F4: a file that would not parse is paired with a sentence about transactions",
    "says nothing was revealed only where no transaction exists at all",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '      return anySent(ledger) || attempt.by === "file"\n',
        "      return anySent(ledger)\n",
    )


# ------------------------------------------- fix round 5: the store, the activity, and the claims
# Round 4 keyed the facts and the activity to one bid and left both in one slot keyed on the wrong
# thing: a send for a second bid overwrote the first bid's facts, and the activity was keyed to the
# EXISTENCE of a ledger, so until the first hash came back `busy` was false through every wallet
# prompt. These mutate the store, the holder, the hash the panel shows, the sentence that reads the
# one durable fact nothing read, and both completeness tables.
@mutation(
    "F5-1: storing one bid's facts throws away every other bid's",
    "never reduces what is known about one bid by storing facts for another",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  return [...held.filter((other) => !same(other.subject, ledger.subject)), merged];\n",
        "  return [merged];\n",
    )


@mutation(
    "F5-1b: a bid accumulates entries, so which ledger is this bid's becomes ambiguous",
    "never reduces what is known about one bid by storing facts for another",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  return [...held.filter((other) => !same(other.subject, ledger.subject)), merged];\n",
        "  return [...held, merged];\n",
    )


@mutation(
    "F5-1c: the first bid's facts are read for the second, so a revert follows the bidder around",
    "does not carry one bid's transaction facts onto another's panel",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  return held.find((ledger) => same(ledger.subject, subject)) ?? emptyLedger(subject);\n",
        "  return held[held.length - 1] ?? emptyLedger(subject);\n",
    )


@mutation(
    "F5-2: THE TENTH DEFECT, BACK: an activity is held against no bid, so every prompt is discarded",
    "keeps an activity for the bid it was started for, whether or not a hash has come back",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  return subject === null ? null : { subject, attempt };\n",
        "  return null;\n",
    )


@mutation(
    "F5-2b: the component records an activity against no bid at all",
    "keys the transaction facts and the activity to the bid being opened",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "    setHeld((all) => storeAttempt(all, heldFor(subject, next)));\n",
        "    setHeld((all) => storeAttempt(all, heldFor(null, next)));\n",
    )


@mutation(
    "F5-2c: the component stores facts over the other bids' rather than beside them",
    "keys the transaction facts and the activity to the bid being opened",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "  const noteLedger = (ledger: RevealLedger) => setLedgers((all) => storeLedger(all, ledger));\n",
        "  const noteLedger = (ledger: RevealLedger) => setLedgers([ledger]);\n",
    )


@mutation(
    "F1-ledger: the chain re-read records nothing, so the strongest fact is held only in the activity",
    "records what asking the chain again settled, and not only what it displays",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  if (settled.phase === "confirmed") return noteConfirmed(ledger, settled.tx);\n',
        "",
    )


@mutation(
    "F1-ledger b: the component displays what the re-read settled without recording it",
    "wires the chain re-read to the transition that settles an unaccounted hash",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "    if (bidLedger !== null) noteLedger(noteSettled(bidLedger, settled));\n",
        "",
    )


@mutation(
    "F4-shows: the hash a phase carries is not counted, so a sentence says it is above where it is not",
    "never says a thing about a control the state does not match",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  return latestHash(ledger) ?? ("tx" in attempt ? attempt.tx : null);\n',
        "  return latestHash(ledger);\n",
    )


@mutation(
    "F4-shows b: the durable hash is not counted, so spent gas points at a row that is not there",
    "never says a thing about a control the state does not match",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  return latestHash(ledger) ?? ("tx" in attempt ? attempt.tx : null);\n',
        '  return "tx" in attempt ? attempt.tx : null;\n',
    )


@mutation(
    "F5-3: nothing says gas went, which is the fact no sentence used to read",
    "says gas was spent exactly where a receipt was mined and nothing else says so",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    !anyGasSpent(ledger) || attempt.phase === "reverted" || attempt.phase === "confirmed"\n',
        '    true || attempt.phase === "reverted" || attempt.phase === "confirmed"\n',
    )


@mutation(
    "F5-3b: gas is claimed spent wherever a hash exists, which a hash alone does not say",
    "says gas was spent exactly where a receipt was mined and nothing else says so",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    !anyGasSpent(ledger) || attempt.phase === "reverted" || attempt.phase === "confirmed"\n',
        '    !anySent(ledger) || attempt.phase === "reverted" || attempt.phase === "confirmed"\n',
    )


@mutation(
    "F3-phrases: a phrase that matches no sentence is restored, which is dead evidence",
    "relates every sentence that names a control to that control",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    { control: "upload-a-file", phrases: ["upload the", "none is asked for"] },\n',
        '    { control: "upload-a-file", phrases: ["upload the", "none is asked for", "the upload is"] },\n',
    )


@mutation(
    "F3-phrases b: the control a sentence names loses its phrase, so naming it goes unwatched",
    "relates every sentence that names a control to that control",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    { control: "read-the-chain-again", phrases: ["Read the chain again"] },\n',
        "",
    )


@mutation(
    "F3-phrases c: the phrases for the rows a sentence points at are emptied",
    "relates every sentence that names a control to that control",
)
def _():
    body = read("lib/v2/bidReveal.ts")
    i = body.index("export const DATUM_PHRASES")
    j = body.index("];\n", i) + len("];\n")
    replace(
        "lib/v2/bidReveal.ts",
        body[i:j],
        "export const DATUM_PHRASES: ReadonlyArray<{ datum: RevealDatum; phrases: ReadonlyArray<string> }> = [];\n",
    )


@mutation(
    "F4-claims: a sentence stops declaring the row it points at",
    "relates every sentence that names a control to that control",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  { say: GAS_ALREADY_SPENT_SAY, shows: ["the-transaction"] },\n',
        "  { say: GAS_ALREADY_SPENT_SAY },\n",
    )


# ------------------------------- the adjudication: one store shape, used twice, and the merge
# The ruling "keyed to one bid is necessary and not sufficient" had been applied to the facts and
# not to the activity, and the facts' own store REPLACED the subject's entry from whatever the
# render that started the write had captured. Two objects, one defect: a second reveal sendable for
# one bid while its wallet prompt was open, and "nothing has been spent on it" over spent gas.
@mutation(
    "A1: storing facts for a bid replaces what was known about it with the write's own capture",
    "never reduces what is known about one bid by storing facts for another",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  const merged = prior === null ? ledger : mergeLedger(prior, ledger);\n",
        "  const merged = ledger;\n",
    )


@mutation(
    "A1b: the merge keeps the incoming facts and drops the landing and the reverts already held",
    "never reduces what is known about one bid by storing facts for another",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  let merged = prior;\n",
        "  let merged = { ...prior, confirmed: null, reverted: [] };\n",
    )


@mutation(
    "A2: the activity store replaces every bid's activity, so starting one ends another's prompt",
    "never ends an activity held for one bid by starting one for another",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  return [...held.filter((other) => !same(other.subject, started.subject)), started];\n",
        "  return [started];\n",
    )


@mutation(
    "A2c: the component writes the activity store from the render's own stale capture",
    "keys the transaction facts and the activity to the bid being opened",
)
def _():
    replace(
        "components/workspace/RevealBid.tsx",
        "    setHeld((all) => storeAttempt(all, heldFor(subject, next)));\n",
        "    setHeld(storeAttempt(held, heldFor(subject, next)));\n",
    )


# ------------------------- the adjudication: the detector, inverted onto the sentences themselves
# A phrase list sees the wordings somebody thought of, and nothing inside it can say it is short.
# The question is asked of sentences instead, in both directions and with a written-out bucket for
# the two that are not panel sentences — so a sentence cannot reach a screen unclassified, and an
# exported sentence cannot stay unlooked-at.
@mutation(
    "D1: an emitted sentence loses its entry, so it reaches a screen unclassified",
    "classifies every sentence it can show, and parks none of them outside the panel",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  { say: NOTHING_REVEALED_SAY },\n",
        "",
    )


@mutation(
    "D1b: a sentence the enumeration cannot reach loses its entry, so nobody classified it",
    "classifies every sentence it can show, and parks none of them outside the panel",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "  { say: DERIVED_REJECTED_SAY },\n",
        "",
    )


@mutation(
    "D1c: a sentence is exported with no entry anywhere, which is how five of them arrived",
    "classifies every sentence it can show, and parks none of them outside the panel",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "export const NOTHING_REVEALED_SAY =\n",
        'export const UNCLASSIFIED_SAY =\n  "A sentence added to this module that nobody has classified, anywhere, in either table.";\n'
        "export const NOTHING_REVEALED_SAY =\n",
    )


@mutation(
    "D2: an inline string literal is pushed into the sentences, which no exported list can see",
    "classifies every sentence it can show, and parks none of them outside the panel",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '  says.push({ tone: "note", say: ASK_FOR_THE_FILE_SAY });\n',
        '  says.push({ tone: "note", say: "Upload the reveal file, in wording nobody classified." });\n',
    )


@mutation(
    "D3: a sentence parked as not-a-panel-sentence is emitted by a panel state after all",
    "classifies every sentence it can show, and parks none of them outside the panel",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        '    says.push({ tone: "note", say: READING_COMMITMENT_SAY });\n',
        '    says.push({ tone: "note", say: REVEAL_SURFACE_SAY });\n',
    )


@mutation(
    "F5-4: the branch that replaces the sentences stops offering the file escape",
    "keeps an uploaded file removable from every state that could be about the wrong bid",
)
def _():
    replace(
        "lib/v2/bidReveal.ts",
        "    escape(said);\n",
        "",
    )


# ============================================================= TASK 7: the receipt is the reveal file
# The receipt and the reveal file are one artifact and one download, because a bidder asked to keep
# two files keeps neither. Every decision that makes that safe is mutated here: the FLATNESS the
# reveal parser depends on, the price staying a decimal string, the purity that makes "the same
# bytes again" true, the facts an earlier visit's record may not claim, and the five sentences.


@mutation(
    "R1: the receipt nests the bid under a sub-object, which breaks every later reveal",
    "is read back by the reveal surface, which is the same file",
)
def _():
    replace(
        "lib/v2/bidReceipt.ts",
        "    ...input.bid,\n",
        "    bid: input.bid,\n",
    )


@mutation(
    "R2: the sentence is no longer the first thing in the file a bidder opens",
    "says plainly that losing it may forfeit the deposit",
)
def _():
    replace(
        "lib/v2/bidReceipt.ts",
        "    keepThisFile: RECEIPT_KEEP_SAY,\n"
        "    // The reveal file, unaltered and unrenamed. Everything else is added beside it.\n"
        "    ...input.bid,\n",
        "    // The reveal file, unaltered and unrenamed. Everything else is added beside it.\n"
        "    ...input.bid,\n"
        "    keepThisFile: RECEIPT_KEEP_SAY,\n",
    )


@mutation(
    "R3: the sealing time is generated rather than read off the record, so two downloads differ",
    "is stable for the same bid, so two downloads do not disagree",
)
def _():
    # A counter and not `Date.now()`: two calls inside one millisecond would agree, and a mutation
    # that passes by coincidence is worse evidence than none.
    replace(
        "lib/v2/bidReceipt.ts",
        "function readableInstant(ms: number): string | null {\n",
        "let STAMPS = 0;\n\nfunction readableInstant(ms: number): string | null {\n",
    )
    replace(
        "lib/v2/bidReceipt.ts",
        "  const at = new Date(ms);\n",
        "  const at = new Date(ms + ++STAMPS);\n",
    )


@mutation(
    "R4: the first half of the instant guard goes, so a hand-edited record throws at the gate",
    "reads an unreadable sealing time as no sealing time rather than throwing",
)
def _():
    replace(
        "lib/v2/bidReceipt.ts",
        "  if (!Number.isSafeInteger(ms)) return null;\n",
        "",
    )


@mutation(
    "R5: the second half of the instant guard goes, so an out-of-range integer throws",
    "reads an unreadable sealing time as no sealing time rather than throwing",
)
def _():
    replace(
        "lib/v2/bidReceipt.ts",
        "  return Number.isNaN(at.getTime()) ? null : at.toISOString();\n",
        "  return at.toISOString();\n",
    )


@mutation(
    "R6: the price is written as a JSON number, which rounds it past 2^53",
    "keeps a price past 2^53 as a decimal string the parse cannot round",
)
def _():
    replace(
        "lib/v2/bidReceipt.ts",
        "    sealedAt: readableInstant(input.bid.savedAt),\n",
        "    price: Number(input.bid.price),\n    sealedAt: readableInstant(input.bid.savedAt),\n",
    )


@mutation(
    "R7: the manifest root is dropped, so nothing says which documents the bid answered",
    "carries the submission time, the manifest root and the commitment",
)
def _():
    replace("lib/v2/bidReceipt.ts", "    manifestRoot: input.manifestRoot,\n", "")


@mutation(
    "R8: the terms hash is dropped, so the receipt is half a record of the agreement",
    "carries the submission time, the manifest root and the commitment",
)
def _():
    replace("lib/v2/bidReceipt.ts", "    termsHash: input.termsHash,\n", "")


@mutation(
    "R9: the registry is dropped, so the commitment cannot be recomputed or found on chain",
    "carries the submission time, the manifest root and the commitment",
)
def _():
    replace("lib/v2/bidReceipt.ts", "    registry: input.registry,\n", "")


@mutation(
    "R10: the sentence that says losing the file may forfeit the deposit is reworded",
    "says plainly that losing it may forfeit the deposit",
)
def _():
    reword("RECEIPT_KEEP_SAY", "lib/v2/bidReceipt.ts")


@mutation(
    "R11: the gate writes the bare record again, so the one download is not the receipt",
    "keeps the gate shut when the download throws",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "      downloadBid(bidReceipt({ bid, registry, ...answered }));\n",
        "      downloadBid(bid);\n",
    )


@mutation(
    "R12: the gate opens because the write was CALLED rather than because it happened",
    "keeps the gate shut when the download throws",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "    setFileDownloaded(failed === null);\n",
        "    setFileDownloaded(true);\n",
    )


@mutation(
    "R13: an earlier visit's record is written out claiming today's pack root and terms",
    "downloads the receipt at the gate, and offers the same bytes again after the commit",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "writeReceipt(existing, { manifestRoot: null, termsHash: null })",
        "writeReceipt(existing, { manifestRoot, termsHash })",
    )


@mutation(
    "R14: a blocked re-download erases the reason the bid was not recorded",
    "downloads the receipt at the gate, and offers the same bytes again after the commit",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "    setReoffered(writeReceipt(saved, { manifestRoot, termsHash }) ?? undefined);\n",
        "    setMessage(writeReceipt(saved, { manifestRoot, termsHash }) ?? undefined);\n",
    )


# Three and not two since the branch fix: the panel for a transaction whose fate is unknown offers
# the file as well, which is half of what keeps the seal from being its only live control. The
# harness refused loudly on the stale count rather than mutating one of three and reading a green
# suite, which is the behaviour this count exists for.
@mutation(
    "R15: the file is never offered again after the commit",
    "downloads the receipt at the gate, and offers the same bytes again after the commit",
)
def _():
    replace("components/workspace/CommitBid.tsx", "        {fileAgain()}\n", "", count=3)


# ------------------- the four sentences the commit surface exported with no test, and the new one
# Task 6's reviewer found four sentences on the reveal surface asserted by nothing; the same gap was
# on the commit surface, in the file Task 6 was told not to touch. These are its drift locks.
#
# ALL SIX FIRST CAME BACK GREEN, AND THAT WAS THE FINDING. `reword` APPENDS to a sentence, and the
# assertions were `expect(code(COMMIT)).toContain(sentence)` — which an appended clause satisfies,
# because the original stays a substring of the longer one. The sixth, SAFE_CANNOT_SIGN_SAY, was
# already on the file and had the same hole; three reviewers had read it as asserted. The tests now
# read each literal out of its declaration and compare it whole.
# Each names ITS OWN test, not a prefix five of them share: a shared substring would report a
# reword as proven whenever any one of the five went red.
COMMIT_SAYS = [
    (
        "SAFE_CANNOT_SIGN_SAY",
        "tells a Safe bidder what the browser's copy is worth, without overstating the file's",
    ),
    (
        "NO_PACK_TO_RECORD_SAY",
        "says, in its own sentence, that there is no published pack to record the bid against",
    ),
    (
        "ALLOWANCE_FIRST_SAY",
        "says, in its own sentence, that a path with no permit needs an allowance first",
    ),
    (
        "CONNECT_TO_BID_SAY",
        "says, in its own sentence, that the bidding wallet and not the sign-in decides",
    ),
    (
        "CHECKING_WALLET_SAY",
        "says, in its own sentence, what it is doing while the wallet is being checked",
    ),
    (
        "SAME_FILE_AGAIN_SAY",
        "says, in its own sentence, that the file offered after the commit is the same file",
    ),
    # The four the branch fix added and the three this round added, through the loop the completeness
    # test gained in fix round 1: rewording any of them reddens it by name.
    (
        "COMMIT_UNCONFIRMED_SAY",
        "holds a written-out literal for every sentence this surface exports",
    ),
    ("COMMIT_REVERTED_SAY", "holds a written-out literal for every sentence this surface exports"),
    (
        "RECHECK_SENDS_NOTHING_SAY",
        "holds a written-out literal for every sentence this surface exports",
    ),
    (
        "RECORD_SENDS_NOTHING_SAY",
        "holds a written-out literal for every sentence this surface exports",
    ),
    ("OPEN_UNCONFIRMED_SAY", "holds a written-out literal for every sentence this surface exports"),
    ("OPEN_REVERTED_SAY", "holds a written-out literal for every sentence this surface exports"),
    (
        "RECEIPT_UNREADABLE_SAY",
        "holds a written-out literal for every sentence this surface exports",
    ),
]

for _commit_say, _commit_test in COMMIT_SAYS:

    @mutation(f"R16: {_commit_say} is reworded", _commit_test)
    def _(_name=_commit_say):
        reword(_name, "components/workspace/CommitBid.tsx")


# A ONE-LINE declaration, deliberately. The first version of this mutation inserted a two-line one,
# which the completeness test's own narrow regex could see — so it probed the form already handled
# and not the form that had been invisible to this machinery since it was written.
@mutation(
    "R17: a seventh sentence is exported on ONE LINE with no literal anywhere",
    "holds a written-out literal for every sentence this surface exports",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "export const SAME_FILE_AGAIN_SAY =\n",
        'export const UNWATCHED_SAY = "A sentence added on one line that no test anywhere writes out.";\n'
        "export const SAME_FILE_AGAIN_SAY =\n",
    )


@mutation(
    "R18: the sealing time is taken from the clock, which two adjacent builds agree about 99.9% of the time",
    "is stable for the same bid, so two downloads do not disagree",
)
def _():
    # The impurity somebody would actually write. The byte comparison passes this in ~199,799 of
    # 200,000 millisecond pairs, so only reading the module decides it.
    replace(
        "lib/v2/bidReceipt.ts",
        "    sealedAt: readableInstant(input.bid.savedAt),\n",
        "    sealedAt: readableInstant(Date.now()),\n",
    )


@mutation(
    "R19: the receipt names the wrong contract, which is worse than naming none",
    "keeps the gate shut when the download throws",
)
def _():
    # USDC_ADDRESS is already imported by this component, so this is a one-token slip away. The file
    # then looks complete and its commitment can never be recomputed.
    replace(
        "components/workspace/CommitBid.tsx",
        "downloadBid(bidReceipt({ bid, registry, ...answered }));",
        "downloadBid(bidReceipt({ bid, registry: USDC_ADDRESS, ...answered }));",
    )


@mutation(
    "R20: a blocked download leaves the commit button disabled and says nothing about why",
    "keeps the gate shut when the download throws",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "    setMessage(failed ?? undefined);\n",
        "    setMessage(undefined);\n",
    )


@mutation(
    "R21: the shared roster shape is narrowed back to the one-line-blind form",
    "sees a sentence declared on one line as well as one declared over two",
)
def _():
    replace(
        "test/sentenceRoster.ts",
        "export const sentenceRoster = () => /^export const ([A-Z_0-9]+_SAY)\\b/gm;",
        "export const sentenceRoster = () => /^export const ([A-Z_0-9]+_SAY) =$/gm;",
    )


# ========================================== the whole-branch review's four required fixes
# F-1 is the blocking one: "Nothing was committed." was asserted over a hash this component was
# holding, with the seal buttons the only live controls — and sealing again replaces this browser's
# copy of a live commitment's secret. F-2 is eighteen bidder-facing sentences whose reword came back
# green because nothing anywhere wrote them out. F-3 is a completeness test that compared names and
# not literals. F-4 was prose, and has no mutation because deleting a false claim is not a decision.


@mutation(
    "B1: the denial is said again over a transaction this page is holding the hash of",
    "never says nothing was committed while it is holding a transaction hash",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        '{stage === "failed" && sent === undefined && (',
        '{stage === "failed" && (',
    )


@mutation(
    "B2: a receipt that could not be read falls back into the catch that reports a failure",
    "holds a receipt it could not read apart from a transaction that reverted",
)
def _():
    # The nested try goes, so an RPC timeout is reported as a transaction that did not happen —
    # which is the state F-1 was about.
    body = read("components/workspace/CommitBid.tsx")
    i = body.index("      // THE RECEIPT READ IS ITS OWN TRY")
    j = body.index('      if (receipt.status !== "success")', i)
    replace(
        "components/workspace/CommitBid.tsx",
        body[i:j],
        "      const receipt = await waitForTransactionReceipt(config, {\n"
        "        hash: txHash,\n"
        "        chainId: chainId as never,\n"
        "      });\n",
    )


@mutation(
    "B3: the unknown-fate panel falls through to the main render, where the seal is the live control",
    "offers the chain and the file, and not the seal, to a bidder whose fate is unknown",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        '  if (stage === "unconfirmed") {\n',
        "  if (false) {\n",
    )


@mutation(
    "B4: the hash is held and never shown, which is the fact the old state wasted",
    "offers the chain and the file, and not the seal, to a bidder whose fate is unknown",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        '          <span className="mono-sm">{sent}</span>\n          {message && (\n',
        "          {message && (\n",
    )


@mutation(
    "B5: the re-check never reaches the recording",
    "reaches the recording through the answer and not beside the question",
)
def _():
    body = read("components/workspace/CommitBid.tsx")
    i = body.index("  async function recheck(txHash: Hex) {")
    j = body.index("  /** An allowance for the deposit", i)
    replace("components/workspace/CommitBid.tsx", body[i:j], body[i:j].replace("    await record(txHash);\n", "", 1))


@mutation(
    "B6: a binding is offered for a transaction nobody has established the fate of",
    "reaches the recording through the answer and not beside the question",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        '          <span className="under-button">{RECHECK_SENDS_NOTHING_SAY}</span>\n',
        '          <span className="under-button">{RECHECK_SENDS_NOTHING_SAY}</span>\n'
        '          <button className="btn" type="button" onClick={() => void record(sent as Hex)}>\n'
        "            Record it now\n"
        "          </button>\n",
    )


# F-3: the completeness test's own title, made true. A seventh sentence with a row and a literal
# nobody compared stayed green, because the only comparisons were six hand-written tests.
@mutation(
    "B7: a seventh sentence is declared with a row whose literal nothing compares",
    "holds a written-out literal for every sentence this surface exports",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "export const SAME_FILE_AGAIN_SAY =\n",
        'export const UNCOMPARED_SAY =\n  "What this component declares.";\n'
        "export const SAME_FILE_AGAIN_SAY =\n",
    )
    replace(
        "test/bidSurface.test.ts",
        '  [\n    "SAME_FILE_AGAIN_SAY",\n',
        '  ["UNCOMPARED_SAY", "A literal nobody compared against the declaration."],\n'
        '  [\n    "SAME_FILE_AGAIN_SAY",\n',
    )


# ------------------------------------------------------ F-2: the eighteen, and the three files
# Every one of these came back GREEN before this round: all three files were already in FILES, so
# the harness had been rewording them and reading a green suite. Lie #1, eighteen times.
BRANCH_SAYS = [
    ("lib/v2/bidTender.ts", "NO_CHAIN_TENDER_SAY"),
    ("lib/v2/bidTender.ts", "OTHER_CHAIN_SAY"),
    ("lib/v2/bidTender.ts", "TENDER_UNREADABLE_SAY"),
    ("lib/v2/bidTender.ts", "QUALIFICATION_UNREADABLE_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "BINDING_SIGNED_OUT_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "BINDING_NO_ORGANISATION_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "BINDING_SESSION_UNREADABLE_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "BINDING_BAD_REQUEST_ID_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "BINDING_NO_TENDER_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "BINDING_NO_PACK_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "BINDING_NOT_STORED_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "FACTS_SIGNED_OUT_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "FACTS_NO_ORGANISATION_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "FACTS_SESSION_UNREADABLE_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "FACTS_BAD_REQUEST_ID_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "FACTS_BAD_ADDRESS_SAY"),
    ("app/app/[org]/requests/[id]/bid/actions.ts", "FACTS_NO_TENDER_SAY"),
    ("app/app/[org]/requests/[id]/bid/page.tsx", "RFQ_ID_TOO_LARGE_SAY"),
]

# Each names the per-file test it should redden, not a prefix the three share: a shared substring
# would report a reword as proven whenever any file's test went red.
_BRANCH_TEST = {
    "lib/v2/bidTender.ts": "holds a written-out literal for every sentence lib/v2/bidTender.ts exports",
    "app/app/[org]/requests/[id]/bid/actions.ts": "holds a written-out literal for every sentence app/app/[org]/requests/[id]/bid/actions.ts exports",
    "app/app/[org]/requests/[id]/bid/page.tsx": "holds a written-out literal for every sentence app/app/[org]/requests/[id]/bid/page.tsx exports",
}

for _rel, _say in BRANCH_SAYS:

    @mutation(f"B8: {_say} is reworded", _BRANCH_TEST[_rel])
    def _(_r=_rel, _n=_say):
        reword(_n, _r)


# ======================================= the adjudication: four text-local defects in the F-1 fix
# Two of them are the same lesson twice: a sentence must not claim something its state cannot know,
# and a sentence must not name a control that is not there. N-1 reintroduced the first through a
# shared helper, in the commit that removed it; N-2 broke the second for the eighth time on this
# branch. N-3 needs no mutation, because deleting a false prose claim is not a decision code makes.


@mutation(
    "C1: the receipt-read failure borrows describeTxError, which says nothing was submitted",
    "describes a receipt it could not read without claiming anything about submission",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "    setMessage(RECEIPT_UNREADABLE_SAY);\n",
        "    setMessage(describeTxError(e));\n",
    )


@mutation(
    "C2: the unknown-fate sentence stops branching, so an open bid is told to keep a secret",
    "says what is true of an open bid, which has no secret and nothing to reveal",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "          {sealed ? COMMIT_UNCONFIRMED_SAY : OPEN_UNCONFIRMED_SAY}\n",
        "          {COMMIT_UNCONFIRMED_SAY}\n",
    )


@mutation(
    "C3: the reverted sentence stops branching, so an open bid is told its seal is unchanged",
    "says what is true of an open bid, which has no secret and nothing to reveal",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "                  {sealed ? COMMIT_REVERTED_SAY : OPEN_REVERTED_SAY}\n",
        "                  {COMMIT_REVERTED_SAY}\n",
    )


@mutation(
    "C4: the unrevealed-deposit warning is shown beside a sentence saying no deposit was taken",
    "warns about an unrevealed deposit only where a commitment was confirmed",
)
def _():
    replace(
        "components/workspace/CommitBid.tsx",
        "                  committed !== undefined ? (\n",
        "                  sent !== undefined ? (\n",
    )


def restore():
    for rel in FILES:
        shutil.copyfile(os.path.join(PRISTINE, rel), os.path.join(WEB, rel))


def main():
    print("=" * 100)
    print("BUILDING THE WORKSPACE PACKAGES, so no run below reads a stale dist")
    build_packages()
    save_pristine()
    print("=" * 100)
    print("BASELINE (must be fully green before anything is mutated)")
    failed, summary, collapsed = run_suite()
    print(f"  {summary}")
    print(f"  failing tests: {failed or 'none'}")
    if failed or collapsed:
        print("  !! BASELINE IS NOT GREEN — stopping. Every red run below would be meaningless.")
        sys.exit(1)

    results = []
    for name, expect, fn in MUTATIONS:
        print("=" * 100)
        print(f"MUTATION: {name}")
        restore()
        fn()
        changed = [rel for rel in FILES if diff(rel)]
        if not changed:
            print("  !! NOTHING CHANGED — the mutation was a no-op. Stopping.")
            sys.exit(2)
        for rel in changed:
            d = diff(rel)
            n = len([l for l in d.splitlines() if l[:1] in "+-" and l[:3] not in ("+++", "---")])
            print(f"  LANDED in {rel}: {n} changed line(s)")
            print("".join(f"    {l}\n" for l in d.splitlines()[2:]))
        failed, summary, collapsed = run_suite()
        hit = expect in [f.split(" > ")[-1] for f in failed] or any(expect in f for f in failed)
        print(f"  {summary}")
        print(f"  failing: {failed or 'none'}")
        print(f"  EXPECTED RED: {expect!r} -> {'YES' if hit else 'NO'}")
        results.append((name, expect, hit, failed))
        restore()
        still = [rel for rel in FILES if diff(rel)]
        if still:
            print(f"  !! RESTORE FAILED for {still}")
            sys.exit(3)
        print("  restored; every file byte-identical to the pristine copy")

    print("=" * 100)
    print("SUMMARY")
    for name, expect, hit, failed in results:
        print(f"  [{'OK ' if hit else 'MISS'}] {name}")
        if not hit:
            print(f"        expected {expect!r}, got {failed}")
    bad = [r for r in results if not r[2]]
    print(f"\n{len(results) - len(bad)}/{len(results)} mutations produced the expected red run")
    sys.exit(0 if not bad else 4)


main()
