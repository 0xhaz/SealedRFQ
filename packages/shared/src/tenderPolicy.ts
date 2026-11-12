/**
 * How much a change to a published tender matters, which decides what it costs to make.
 *
 * Only `material` mints a new pack version: a clarification restates what the pack already
 * meant, so bids priced against the current root stay valid. `fundamental` is a different tender and
 * is not an addendum at all.
 */
export type ChangeTier = "clarification" | "material" | "fundamental";

/**
 * A tender's timing rules, as data the core reads.
 *
 * Public procurement regimes impose statutory minimum periods and mandatory extensions; private
 * tendering imposes none. Keeping the rules in a value rather than a branch means a new regime is a
 * new entry here, not a change to the code that publishes or amends a tender.
 */
export type TenderPolicy = {
  id: string;
  /** Shortest lawful window from dispatch to deadline, in days. `null` when there is no minimum. */
  minTenderDays: number | null;
  /**
   * Always `false`, and typed so: no regime may shorten a published window. Suppliers plan work
   * around the closing date, so an earlier one is a different tender, not an extension. The field
   * exists so the rule is visible on the policy, and the type stops a policy from loosening it.
   */
  allowsEarlierDeadline: false;
  /** Days of extension owed when an answer lands late in the window. `null` when none is owed. */
  requiresExtensionOnLateAnswerDays: number | null;
};

/** The only regime shipped. Everything else is added as another policy, not another code path. */
export const PRIVATE_POLICY: TenderPolicy = {
  id: "private",
  minTenderDays: null,
  allowsEarlierDeadline: false,
  requiresExtensionOnLateAnswerDays: null,
};

// A day is 24 hours of UTC time: an approximation, chosen so the result never depends on the
// server's timezone. It is not calendar-day arithmetic. Across a fall-back DST change, 30 calendar
// days is 30x24+1 hours, so this lands an hour short of that, and a minimum is a floor, so short is
// the unsafe direction. Harmless while `private` declares no minimum; revisit, against the actual
// rule's definition of a day, when a regime with a real minimum is added.
const DAY_MS = 24 * 60 * 60 * 1000;

/** The soonest a tender dispatched at `dispatchedAt` may close, or `null` when the policy sets no minimum. */
export function earliestLawfulDeadline(policy: TenderPolicy, dispatchedAt: Date): Date | null {
  // Throws rather than returning an Invalid Date, which would compare false against every deadline
  // and so look lawful. There is no refusal channel in this return type, and a garbage dispatch time
  // is a caller bug; checkDeadlineMove refuses the same input in its own result type.
  if (Number.isNaN(dispatchedAt.getTime()))
    throw new RangeError("dispatchedAt is not a valid date");
  if (policy.minTenderDays === null) return null;
  return new Date(dispatchedAt.getTime() + policy.minTenderDays * DAY_MS);
}

/**
 * Whether a published deadline may move from `from` to `to`.
 *
 * Only later is allowed, under every policy. Same instant is refused too: an addendum exists to
 * record a change, and a no-op would mint a version that differs from its predecessor in nothing.
 */
export function checkDeadlineMove(
  policy: TenderPolicy,
  from: Date,
  to: Date,
): { ok: true } | { ok: false; reason: string } {
  const f = from.getTime();
  const t = to.getTime();
  // An invalid Date compares false both ways, so without this it would slip past both checks below.
  if (Number.isNaN(f) || Number.isNaN(t)) {
    return { ok: false, reason: "The deadline is not a valid date." };
  }
  if (t === f) {
    return { ok: false, reason: "The new deadline is the same instant, so it is not a change." };
  }
  // Unconditional, not gated on `policy.allowsEarlierDeadline`: policies may later be loaded as
  // data, and a stray `true` there must not be able to shorten a window suppliers planned around.
  if (t < f) {
    return {
      ok: false,
      reason: "A published deadline cannot move earlier; suppliers have planned around it.",
    };
  }
  return { ok: true };
}
