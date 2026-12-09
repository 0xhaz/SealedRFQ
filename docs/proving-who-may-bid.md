# Proving who may bid

A buyer can require that bidders prove themselves on Concordium before bidding opens.
This page is what that check is, what it discloses, and the four things it does not establish.

Sealed bidding only means something if the sealed envelopes came from the people they claim to
have come from. A tender that counts bids, caps spend per supplier, or promises a minimum number
of independent bidders is counting wallets unless something behind the wallets is checked, and
wallets are free. That is the gap this layer closes, and it closes it before bidding opens rather
than after an award is questioned.

## What the buyer decides

Requiring the check is the buyer's call on their own tender, made with `requireConcordium(rfqId)`
after the tender is published. A tender without it takes bids from any address, and its public
notice says so.

The rule itself is the deployment's: a supplier proves **residence within an accepted set of
countries**, currently `DK`, `FI`, `NO` and `SE`, attested by Concordium identity provider 0 on
testnet. A buyer choosing their own country set per tender is a change to the statement sent to
the wallet, and it is not built yet.

Arming the gate on a tender that has no qualifier wired up reverts with
`ConcordiumQualifierNotSet`. A tender that demands a check the deployment cannot perform takes no
bids at all rather than taking them unchecked.

## What the supplier proves

At [`/qualify`](https://www.sealedrfq.com/qualify) a supplier connects a Concordium wallet and
answers the statement with a zero-knowledge proof. What the proof discloses is that the rule is
met. Not the name on the credential, not the date of birth, not the document number, and not which
of the four countries it is.

Three things have to be true before a proof can be made, and the page says which one is missing
rather than refusing flatly:

- You are signed in. The seat a proof claims belongs to a company, and which company is read from
  your session rather than from anything typed on the page.
- An organisation is active on that session. A qualification is recorded for a company, not for a
  person.
- The address you are proving for is a live wallet link of that organisation. A colleague's link
  counts the same as your own, because only one account anywhere holds the live link for an
  address.

The last one is refused rather than warned about. A seat taken by a mistyped address can never be
freed, because moving a seat between wallets is not built.

## The seat belongs to the company

Each qualification carries a **nullifier** scoped to one tender. Two wallets belonging to the same
entity produce the same nullifier for that tender, so the second is refused with
`NullifierAlreadyUsed`. One company gets one seat, however many wallets its people hold, and
whoever proves first takes it.

This is what a minimum-bidder rule has to mean to mean anything. Three bids from three addresses
one company controls is one bidder wearing three hats, and no amount of counting on chain can see
that without a subject behind the addresses.

The seat binds to the address it was proved with and stays there. Revoking the qualification does
not free it, and nobody, operator included, can move it. A company-owned Safe is the wallet to
prove with, because the seat then outlives whoever holds the keys.

## Checked twice, and the second time is the point

The registry asks the qualifier at the **bid** and again at the **award**.

The second check exists because a contract cannot see a revocation. An identity provider can
revoke a credential the day after a bid is sealed, and nothing on Arc would know. So a
qualification is time-bounded: 24 hours on this deployment, read off the qualifier contract rather
than written into the application, and a supplier bidding across a longer window refreshes it.

It refuses the **award**, not the reveal. A supplier whose proof lapsed loses the tender and keeps
the deposit they posted while they were eligible. Refusing the reveal would take the deposit too,
for a lapse that happened after they had done everything the tender asked.

| Refusal | When | What happened |
|---|---|---|
| `NotQualified` | At the bid | No current proof for this tender from this address |
| `NullifierAlreadyUsed` | At the bid | The company's seat on this tender is already held by another address |
| `QualificationExpired` | At the award | Eligible when they bid, not when the money was about to move |
| `ConcordiumQualifierNotSet` | At arming | The tender asked for a check this deployment cannot perform |

## Checking it yourself

None of the above is worth anything on our word, so:

- [`/evidence`](https://www.sealedrfq.com/evidence) re-runs every check live against a Concordium
  node when you load it. Nothing on it is cached from a build.
- `ConcordiumEpochRegistry` verifies a quorum-signed Concordium finalization certificate on Arc
  before any qualification is recorded. A qualifier that cannot produce a genuine, recent
  certificate registers nothing, whatever it claims to have checked. It is fail-closed: a reward
  period with no registered committee refuses every certificate.
- The contracts are on Arc testnet and readable: `ConcordiumQualifier` at
  `0xfF49A3A89739b390161Be11F57dd5c945647C334`, `ConcordiumEpochRegistry` at
  `0xf5c335a603193ca5CBb93b6362510d022F264EA6`, and the registry that asks them at
  `0x24cedDfcBd0E63829a561fb5c701a9Dc4430FF6c`.

The evaluator has an identity on the same chain, which is a separate claim and checked separately.
[Verifying a decision](verifying-a-decision.md) covers it.

## What this does not establish

Four limits. An identity claim that overstates itself is worse than no identity claim at all,
because the second one nobody relies on.

**Identity provider 0 on Concordium testnet is the test issuer and attests without checking
anything.** A qualification here is a testnet identity. It is not a verified company, and this
page will not describe it as one.

**A residence proof is an attribute of the person signing.** It is not evidence that the company is
trading, that it is solvent, or that the signer may contract for it. Those are the checks
procurement prequalification actually does, and none of them is this.

**The proof binds to an address without showing that whoever asked controls it.** That needs an
organisation-signer layer, which does not exist yet. What stands in for it today is the wallet
link: the address has to be one the organisation already registered.

**The nullifier is an HMAC over a server-held secret.** The contract enforces that one nullifier is
claimed once per tender; deriving it honestly is the verifier's job. A dishonest verifier could
issue two for one entity. Concordium's committee is registered by an updater for the same kind of
reason, since Concordium exposes no state proof for its own signer set, and that is tolerable only
because it is public and falsifiable: read the committee off a node and compare it with the hash
registered on Arc.
