# Open tenders: what V1 did, what V2 does, and what to build

Written because a supplier cannot currently find work they were not personally invited to, which
is a poor position for an application with no liquidity yet. This compares the two designs, says
what the change actually costs, and ends with two decisions that are not mine to make.

## How V1 did it

One page, `apps/web/app/rfqs/page.tsx`, called **the RFQ board**. It called `listRfqs()`, which
reads `rfqCount()` off the registry and then every RFQ by id, newest first. Category, region and
"open only" filters on top. No database involved at any point.

Everyone saw every tender, because the chain is public and the page was simply a view onto it.
Visibility and permission were separate concerns:

- **Seeing** a tender required nothing. It was on a public chain.
- **Bidding** required being invited (`inviteOnly`) or qualified, enforced in `_screenBidder` at
  the moment of `commitBid` — not by hiding the tender.

A supplier browsed, found something, and discovered whether they could bid on it.

## How V2 does it

Discovery moved into the database, under row-level security. The live policy is:

```
requests_owner_or_invited: (org_id = app.active_org()) OR app.invited_to_request(id)
```

A supplier sees a request if they were invited to it, and otherwise does not know it exists.

**`invite_only` is not in that policy.** The column exists (`0001_tenancy.sql:71`, default `true`),
`createRequest` takes it as an optional argument, the publish page reads it — and **no caller ever
passes `false`**. So the open-tender concept is present in the schema, inert in practice, and
would not change visibility even if it were set, because the policy does not consult it.

## The part that makes this a bad trade

**A published tender is already public.** Anyone holding the registry address can read
`rfqCount()` and `getRFQ(i)` and learn that a tender exists, its budget, buyer stake, deposit,
category, region, deadlines, phase, bid count and invitee list.

What the workspace hides is the **title and the description**, which live only in Postgres. The
`metadataHash` commits to the title without revealing it.

So V2's privacy here is partial and its discovery loss is total. Hiding the tender from suppliers
does not hide the tender — it hides the *words*, from the only people who would have acted on
them. That is the worst of both unless the title itself is the sensitive part, which for
"200 barcode scanner, USB-C" it plainly is not, and for a confidential restructuring it plainly is.

## The useful discovery

`listRfqs()` (`lib/rfq.ts:95`), `lib/boardFilter.ts` and `lib/taxonomy.ts` **all survived the
refactor and have no callers.** The board's machinery is intact and orphaned; only the page that
mounted it was deleted. Re-mounting it is far cheaper than building discovery.

One correction needed: `lib/rfq.ts:40` points `registry` at `contracts.RFQRegistry`, which is the
**V1** deployment. A board for V2 reads `QualifiedRFQRegistryV2` from `5042002-v2.json`.

## Three options

### A. Re-mount the public board, pointed at V2

A page that reads the chain and lists every V2 tender, with the filters that already exist. Public,
no account, no database, no migration.

- **What it shows:** budget, category, region, phase, deadlines, bid count, whether it is invite-only.
  **Not titles** — those are not on chain.
- **Cost:** small. The code exists; it needs a page, a registry swap and the V2 ABI.
- **What it solves:** the launch problem directly. A supplier who has not signed up can see there is
  real activity before deciding the account is worth creating. It also strengthens the project's
  central claim, since the board is another thing a stranger can check without trusting us.
- **What it does not solve:** a registered supplier still cannot see what a tender is *called*, so
  they cannot tell whether it is for them.

### B. Open tenders in the workspace

Make `invite_only = false` mean something: a policy term so an open request is visible beyond its
invitees, a choice in the UI, and a browse surface for signed-in suppliers.

- **What it shows:** the title and description, to every organisation.
- **Cost:** a migration (a definer helper plus a policy term, following `0020`'s shape), a choice
  at creation or at "Open for responses", a nav entry under SOURCING, and tests. Bids stay private
  either way — `responses_author_or_buyer` already scopes those to their author and the buyer, so
  opening a tender does not open the bidding.
- **What it solves:** a registered supplier finding work they were not invited to.
- **The real decision it forces:** whether publishing a tender makes its title public.

### C. Both, in that order

The board is the shop window for people who have not signed up; the workspace list is for those who
have. They answer different halves of the same problem and neither replaces the other.

## What I would do

**A first, then B.** Your argument is about suppliers who have not registered yet — people deciding
whether this is worth an account. A public board speaks to exactly them, costs the least, needs no
migration and forces no privacy decision. B is the better feature and the slower one, and it
depends on a decision about titles that deserves its own thought rather than being carried along.

Neither changes the contract. Invitation stays enforced on chain in `_screenBidder`, separately
from qualification — ADR-022 is explicit that an app-level list is necessary for a tidy interface
and never sufficient for refusing anybody, and none of this touches that.

## The two decisions

**1. Does publishing a tender make its title public?** A always shows on-chain facts and never
titles. B shows titles to every organisation for an open tender. If the answer is "sometimes", then
open-versus-invite is a per-tender choice and the buyer needs to understand what they are choosing
at the moment they choose it.

**2. What does a new request default to?** Only meaningful once B exists. Invite-only is the safe
default and the one that never leaks commercial intent by accident; open is the one that serves a
marketplace with no liquidity. Forcing the choice at creation avoids both failure modes at the cost
of one more required field.

## What this plan deliberately leaves out

- **Notifying suppliers** of a new tender in their categories. The directory already carries
  capability tags and service regions, so the matching data exists, but nothing sends anything and
  an invitation is currently the only signal a supplier gets.
- **Hiding a buyer's identity** on an open tender. The chain shows the buyer's address regardless,
  so this would be a half-measure dressed as a protection.
- **Closing a tender early** once enough bids arrive. V1 had no such thing either.
