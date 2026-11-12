/**
 * How much a change to a published tender matters, which decides what it costs to make.
 *
 * Only `material` mints a new pack version (Task 6): a clarification restates what the pack already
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

// A day is 24 hours of UTC time, not a calendar day: local-time arithmetic would shift the result
// across a DST change, and a statutory minimum must not depend on the server's timezone.
const DAY_MS = 24 * 60 * 60 * 1000;

/** The soonest a tender dispatched at `dispatchedAt` may close, or `null` when the policy sets no minimum. */
export function earliestLawfulDeadline(policy: TenderPolicy, dispatchedAt: Date): Date | null {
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
  if (t < f && !policy.allowsEarlierDeadline) {
    return {
      ok: false,
      reason: "A published deadline cannot move earlier; suppliers have planned around it.",
    };
  }
  return { ok: true };
}
