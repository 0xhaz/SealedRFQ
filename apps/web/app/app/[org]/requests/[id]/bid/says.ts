/**
 * Every sentence the bid actions can show a bidder, and the shapes they answer in.
 *
 * WHY THESE LEFT `actions.ts`, WHICH IS THE WHOLE REASON THIS FILE EXISTS. That module is
 * `"use server"`, and a `"use server"` module may export ONLY async functions — Next rejects
 * anything else, and it does not reject it narrowly: it treats the module as having no exports at
 * all, so `import { recordBidBindingAction }` fails with "the module has no exports" and the real
 * cause is twenty lines away. `tsc --noEmit` is clean throughout, because this is a framework rule
 * and not a type rule, which is why it survived here for as long as it did.
 *
 * It survived specifically because CI never reached the build. `biome check .` had failed on every
 * push to main since September, so `pnpm build` was skipped every time; the first green lint run
 * was the first time anything compiled this module under Next's rules.
 *
 * THE SENTENCES ARE STILL WRITTEN OUT ONE PER REFUSAL, and `test/bidSentences.test.ts` still reads
 * this file's source to prove each one has a literal in a test. None of them equals a database
 * error, so a caller can tell which layer said no.
 */
import type { BidderFacts } from "@/lib/v2/bidCommit";
import type { BidSigner } from "@/lib/v2/bidAuthority";
import type { Hex } from "viem";

export type ProposalResult = { ok: true; proposalHash: Hex } | { ok: false; say: string };

/**
 * Each refusal is its own constant with its own sentence, and the tests write the sentences out
 * literally. None of them equals a database error, so a caller can tell which layer said no.
 */
export const SIGNED_OUT_SAY = "sign in before attaching a proposal to a bid";

export const NO_ORGANISATION_SAY =
  "choose the organisation you are bidding for before attaching a proposal";

export const SESSION_UNREADABLE_SAY =
  "your session could not be read just now, so the proposal was not attached; try again shortly";

export const BAD_REQUEST_ID_SAY =
  "this page passed a tender id that is not a valid id, so the proposal was not attached; this is a fault in the page, not in your file";

export const NO_FILE_SAY = "choose the proposal file to attach to this bid";

export const NOT_SEALED_SAY =
  "the proposal was stored but could not be sealed, so it was not attached: an unsealed proposal would be readable by the buyer before bidding closes, which is the one thing attaching it must not do";

export const EMPTY_FILE_SAY =
  "that proposal file is empty, and a bid cannot commit to a document with nothing in it";

export const NOT_STORED_SAY =
  "the proposal could not be stored, so nothing was attached; try again";

/** Policy, not architecture: set BID_PROPOSAL_MAX_BYTES to change it. The default is conservative. */
export const DEFAULT_MAX_PROPOSAL_BYTES = 900_000;

export const tooLargeSay = (limit: number) =>
  `that proposal is larger than the ${limit} byte limit; reduce its size or split attachments out, then choose it again`;

/**
 * Record what a bid answered: the pack version it was priced against, and the terms it accepted.
 *
 * AFTER THE TRANSACTION, DELIBERATELY, AND NOT BEFORE IT. This is the last step of a commit and it
 * runs once the chain has confirmed. If it fails, the bid exists with no record of what it
 * answered, which is `describeBinding`'s `absent` — a state sub-project 1 already built an honest
 * sentence for, asking the bidder to confirm which version they priced. Recording first would
 * instead leave bindings for bids that were never placed, and `bid_bindings` has no UPDATE and no
 * DELETE path through this role to withdraw one. A retry is safe: the primary key makes a second
 * attempt a refusal rather than a second row, which is why the surface offers one.
 *
 * `requestId` IS THE ROUTE'S, bound by the page, for the reason `attachProposalAction` gives at
 * length: a caller controls what it posts, and this value decides which tender a record lands
 * against.
 *
 * THE ROOT IS CHECKED AND NOT RECOMPUTED. The browser presents the root its transaction actually
 * priced, the same way `PublishToArc` presents the root its transaction committed: an addendum may
 * have landed while the form was open, and a stale root is a true fact about the bid that
 * re-reading the current one would quietly overwrite. `bindingRecordable` therefore asks whether
 * this tender ever published that root, and whether the terms accepted are the terms this tender
 * states.
 */
export type BindingRecorded = { ok: true } | { ok: false; say: string };

export const BINDING_SIGNED_OUT_SAY =
  "sign in before recording what your bid answered; the bid itself is on chain and unaffected";

export const BINDING_NO_ORGANISATION_SAY =
  "choose the organisation you bid for before recording what your bid answered; the bid itself is on chain and unaffected";

export const BINDING_SESSION_UNREADABLE_SAY =
  "your session could not be read just now, so what your bid answered was not recorded; the bid itself is on chain and unaffected, and this can be retried";

export const BINDING_BAD_REQUEST_ID_SAY =
  "this page passed a tender id that is not a valid id, so what your bid answered was not recorded; this is a fault in the page, not in your bid";

export const BINDING_NO_TENDER_SAY =
  "that tender is not one you can record a bid against, so what your bid answered was not recorded";

export const BINDING_NO_PACK_SAY =
  "this tender has published no document pack, so there is no version for a bid to have been priced against";

export const BINDING_NOT_STORED_SAY =
  "what your bid answered could not be written down, so only the commitment on chain says the bid exists; this can be retried";

/**
 * What the server can honestly say about the wallet the bidder has connected.
 *
 * THE ADDRESS IS THE CALLER'S AND THE ANSWER IS THE SERVER'S, which is the whole shape of this
 * action. The address that commits is the one the browser connected — not any row belonging to
 * whoever is signed in — so it has to arrive from the caller. Everything said about it is read here,
 * under this session's own organisation: `orgLiveWalletKind` through `bidderAccountType` (0036's
 * scalar, which answers about one NAMED address and so never enumerates a colleague's wallets), the
 * qualifier the tender actually gates on, and the company's own nomination rows.
 *
 * AN ADDRESS IS NOT A CAPABILITY HERE. The three answers are a wallet kind, a boolean from a public
 * view function, and a verdict over rows this session's policy already admits — so asking about an
 * address nobody at this company has linked returns `"unlinked"`, which is what a stranger would
 * learn by connecting that wallet themselves. Nothing is written and nothing is authorised: the
 * chain authorises by address, and `recordBidBinding` checks its own inputs independently.
 *
 * `nominated` AND `nowMs` COME BACK WITH THE VERDICT because the band and the currency cannot be
 * decided yet — there is no price until one is typed. The rows are `listSigners`'s own, filtered by
 * nothing here: which of them count is `bidAuthority`'s decision, and a caller that pre-filters the
 * lapsed ones turns "nominated but nothing in force" into "nobody ever opted in". They are already
 * row-level-security filtered, so this hands the browser what its own session may read.
 */
export type BidderFactsRead =
  | { ok: true; facts: BidderFacts; nominated: BidSigner[]; nowMs: number }
  | { ok: false; say: string };

export const FACTS_SIGNED_OUT_SAY =
  "sign in before bidding; which company a bid is placed for is read from your session rather than from anything this page sends";

export const FACTS_NO_ORGANISATION_SAY =
  "choose the organisation you are bidding for before connecting a wallet to bid with";

export const FACTS_SESSION_UNREADABLE_SAY =
  "your session could not be read just now, so your wallet was not checked and no bid is offered; try again shortly";

export const FACTS_BAD_REQUEST_ID_SAY =
  "this page passed a tender id that is not a valid id, so your wallet was not checked; this is a fault in the page, not in your wallet";

export const FACTS_BAD_ADDRESS_SAY =
  "that is not an address a bid can be placed from (an EVM address is 0x followed by 40 hex characters)";

export const FACTS_NO_TENDER_SAY =
  "that tender is not one you can bid on, so your wallet was not checked against it";

/**
 * The largest proposal this deployment accepts, from the environment or the default above.
 *
 * HERE RATHER THAN IN `actions.ts` for that module's own reason: it is a plain function, and a
 * `"use server"` module may export only async ones. It also belongs beside the limit it falls back
 * to and the sentence that quotes it — three facts about one rule, which were in two files.
 *
 * Read at CALL time and not at import time, so a test can stub the variable and a deployment can
 * change it without a rebuild.
 */
export function maxProposalBytes(): number {
  const n = Number(process.env.BID_PROPOSAL_MAX_BYTES);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_PROPOSAL_BYTES;
}
