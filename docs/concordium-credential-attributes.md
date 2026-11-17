# What a Concordium testnet credential carries

Status: **partly answered, and the part that matters is undetermined.** Written 2026-11-18.

Nothing here was observed on a real credential. No wallet action was possible, so every claim
about *populated* or *empty* attributes below is either a statement about what the protocol and SDK
allow, or marked undetermined.

## What was established

- **The five tags exist in the protocol and the SDK.** `@concordium/web-sdk` 8.1.1 defines
  `lei` (13), `legalName` (14), `legalCountry` (15), `businessNumber` (16) and `registrationAuth`
  (17) in `AttributesKeys` / `AttributeKeyString`. The changelog says company attributes arrived
  with rust-bindings 3.2.0 and that company account creation is supported through the SDK. That
  shows the tags are *defined*. It says nothing about whether any issuer fills them.
- **Testnet has five identity providers** (read live from `grpc.testnet.concordium.com:20000`,
  `getIdentityProviders`, read-only): 0 "Concordium testnet IP", 1 Notabene (Staging),
  3 Digital Trust Solutions TestNet, 4 Global FinReg Testnet, 5 Dataspike. The on-chain metadata is
  only name, URL and description; it does not list which attributes each issuer populates.
- **Issuer 4, Global FinReg Testnet, describes itself as "Providing identities for companies and
  individuals."** It is the only testnet issuer whose own description claims company identities.
  Concordium's public announcement names Global FinReg as a corporate identity provider on the
  network. That is a claim by the issuer and by Concordium, not something observed in a credential.
- **Issuer 0 is not described as checking anything.** Its metadata is just "Concordium testnet
  identity provider" with an empty URL. The project's working assumption, recorded in the spec, is
  that it attests without verifying. Nothing found contradicts that and nothing confirms it
  independently.

## Per-tag status for issuer 0 (the issuer the deployed policy uses)

| Tag | Status |
| --- | --- |
| `legalName` | undetermined |
| `legalCountry` | undetermined |
| `businessNumber` | undetermined |
| `registrationAuth` | undetermined |
| `lei` | undetermined |

Why undetermined: the chain stores only a commitment to a credential's attributes, so attribute
values cannot be read from the chain or from issuer metadata. They are visible only to the holder
of the identity object, or in a proof the holder chooses to make. Issuer 0's identity object is
created in the Concordium wallet; the deployed policy requests only `countryOfResidence` set
membership, so no company tag has ever been asked of a live credential here.

A wallet can also be asked to prove a tag the credential lacks, and the failure mode (error versus
empty string versus unsatisfiable statement) is itself unverified.

## What a test issuer's attestation is worth

Nothing as evidence. Issuer 0 on testnet attests whatever the holder typed; a value it signs is
not a registry lookup. Even if all five tags prove populated on issuer 0, a `businessNumber` there
is self-asserted, and using it as an organisation's identity would be no stronger than an internal
workspace id. Only a value issued by a provider that actually checked a registration (issuer 4 is
the candidate, and only on mainnet-grade verification, which a testnet service need not perform)
could carry third-party weight, and testnet credentials from any issuer should not be treated as
verified.

## What would settle it

1. In the Concordium Browser Wallet on testnet, create an identity with **issuer 0** and look at
   the attribute list in the wallet. Record which of the five tags appear and whether they are
   non-empty. Expected cost: minutes, one person with the wallet.
2. Repeat with **issuer 4 (Global FinReg Testnet)** choosing the company identity flow. Record the
   same, and whether `businessNumber` and `registrationAuth` hold real-looking registry data or
   whatever was typed into the onboarding form.
3. Request a proof with a `RevealAttribute` for `businessNumber` and `registrationAuth` through the
   existing verify flow against each credential, and record what the wallet does. This is the only
   test that shows whether the project can *obtain* the value, not just that the credential holds
   it.
4. Ask Global FinReg (or read their integration docs) whether testnet onboarding verifies against a
   registry or accepts unverified entries.

## Consequence for the design

The answer needed to choose the nullifier subject is not available. The safe reading is: treat the
registration-number subject as **unavailable until steps 1 to 3 pass**, and use the internal
workspace organisation id, labelled as self-asserted. The upgrade stays open, because the tags
exist and a company-focused issuer is on testnet.
