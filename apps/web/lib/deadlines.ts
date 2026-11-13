import type { DurationUnit } from "./duration";

/**
 * Tender deadlines as dates, which is how buyers actually think about them.
 *
 * The contract has always stored absolute unix timestamps; only this form used to think in
 * "minutes from now", which is a demo affordance and reads as a toy to anyone who runs tenders for
 * a living. A closing date is part of the tender notice.
 *
 * Everything here is checked against *chain* time rather than the browser's. That matters more with
 * a date picker than it did with offsets: a machine whose clock is behind will happily offer a time
 * that looks future to the person choosing it and is already past on-chain, and the only symptom
 * would be a rejected transaction.
 */

/** `<input type="datetime-local">` gives local wall-clock with no zone; treat it as the user's own. */
export function toUnix(local: string): number | null {
  if (!local) return null;
  const ms = new Date(local).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** Formats unix seconds back into the value a datetime-local input expects, in local time. */
export function toLocalInput(unix: number): string {
  const d = new Date(unix * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * The two dates the buyer still types, and the one that is no longer among them.
 *
 * `bid` IS NOT A FIELD ANY MORE, AND THAT IS THE POINT. The closing date a supplier is shown lives
 * in `pack_versions.deadline_at`: it is hashed into the manifest root, it is what the public pack
 * page prints as "Bidding closes", and an addendum is the instrument that moves it. It used to be
 * typed a *second* time on the publish form, which is the value `RFQRegistry` actually enforces —
 * so a buyer could publish a pack closing on the 30th and escrow a tender that refused bids after
 * the 20th, with the page saying one date, the contract enforcing the other, and nothing anywhere
 * comparing them.
 *
 * A compare-and-refuse was the obvious fix and is the weaker one: it leaves the buyer typing the
 * same date twice and leaves the two fields free to drift between the typing and the signing.
 * Removing the input removes the class of defect, so `bidDeadline` now derives from the published
 * pack and `checkDeadlines` takes it as an argument rather than reading it from a form.
 *
 * Reveal and award stay here. Neither is in the pack — neither is a term a bidder prices against —
 * and both are the buyer's own timetable for the work that follows bidding.
 */
export type Deadlines = { reveal: string; award: string };

/** An amount and a unit, matching the duration selector on the form. */
export type WindowSpec = [amount: string, unit: DurationUnit];

/**
 * The same order the contract requires, checked before a wallet is ever opened. Mirrors
 * RFQRegistry._validate: now < bid < reveal < award.
 *
 * `bid` is a unix instant and not a form field: it is the published pack version's `deadline_at`,
 * which is the one closing date in this system. See `Deadlines` above for why it stopped being
 * typed here, and `buildCreateParams` for where it comes from.
 *
 * ITS REFUSAL NAMES A DIFFERENT INSTRUMENT FROM THE OTHER THREE, which is the reason it is a
 * separate branch rather than folded into the ordering checks. A reveal date in the wrong place is
 * a field on this form and the buyer fixes it here. A closing date that has already passed is not
 * on this form at all — the pack is published and its deadline is hashed into a root — so the fix
 * is an addendum extending it, on the pack page, and a message telling the buyer to correct a field
 * they cannot see would be a dead end.
 */
export function checkDeadlines(d: Deadlines, chainNow: number, bid: number): string | null {
  const reveal = toUnix(d.reveal);
  const award = toUnix(d.award);

  if (reveal === null || award === null) {
    return "Set both dates: when revealing closes, and the award deadline.";
  }
  if (bid <= chainNow) {
    return "This pack's closing date has already passed, so bidding would close in the past and the contract would refuse the tender. Issue an addendum extending the deadline on the document pack page, then publish. If this looks wrong, this device's clock may differ from the network's.";
  }
  if (reveal <= bid) return "Revealing has to close after bidding does.";
  if (award <= reveal) return "The award deadline has to come after revealing closes.";
  return null;
}

/**
 * Timetables a buyer would actually use, each carrying the delivery and acceptance windows that
 * belong with it.
 *
 * Those two are durations rather than dates, so they were previously left untouched by a preset —
 * which meant picking a short timetable gave a tender whose bidding closed in minutes and whose
 * milestones were due in a fortnight. A timetable should set the whole clock, not part of it.
 *
 * There was a fourth, "Demo", running the whole lifecycle in minutes. It was written for a testnet
 * walkthrough and removed when this went to mainnet: offering a twelve-minute bidding window on a
 * form that spends real USDC invites a tender no supplier can see in time, and the deposits of
 * anyone who does are real. A short timetable can still be typed in by hand — it just is not
 * offered as a one-click default.
 */
export const PRESETS: {
  label: string;
  hint: string;
  offsets: [number, number, number];
  windows: { delivery: WindowSpec; accept: WindowSpec };
}[] = [
  {
    label: "2 weeks",
    hint: "bids close in 14 days",
    offsets: [14 * 1440, 15 * 1440, 21 * 1440],
    windows: { delivery: ["14", "days"], accept: ["3", "days"] },
  },
  {
    label: "1 week",
    hint: "bids close in 7 days",
    offsets: [7 * 1440, 8 * 1440, 14 * 1440],
    windows: { delivery: ["7", "days"], accept: ["2", "days"] },
  },
  {
    label: "48 hours",
    hint: "for an urgent buy",
    offsets: [2880, 3240, 5760],
    windows: { delivery: ["24", "hours"], accept: ["4", "hours"] },
  },
];

/**
 * Builds the two input values from a preset, measured from the pack's closing date.
 *
 * ANCHORED ON `bid` AND NOT ON CHAIN TIME, now that the closing date is the pack's. The offsets are
 * still measured from "now" as a timetable — 14 days to bid, a day to reveal, a week to award — so
 * what a preset actually describes is the *shape* of the clock, and the shape is preserved by
 * keeping each gap and sliding the whole thing to where bidding really closes. Measured from chain
 * time instead, the "48 hours" preset on a pack that closes in a fortnight would offer a reveal
 * deadline eleven days before bidding ended, which `checkDeadlines` refuses and which would read to
 * a buyer as the preset being broken.
 *
 * `offsetsMinutes[0]` is therefore a reference point and not an output: it is what the other two
 * are relative to.
 */
export function applyPreset(offsetsMinutes: [number, number, number], bid: number): Deadlines {
  const [b, r, a] = offsetsMinutes;
  return {
    reveal: toLocalInput(bid + (r - b) * 60),
    award: toLocalInput(bid + (a - b) * 60),
  };
}
