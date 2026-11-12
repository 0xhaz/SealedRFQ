/**
 * Reward-period transitions, and the quorum arithmetic that must not be done in a double.
 *
 * Everything here is pure and takes both chains' views as arguments, so every transition case is
 * drivable in a test with no node and no RPC. That is deliberate: the cases that matter are the
 * ones you cannot arrange on demand against a live chain — the half-hour either side of a reward
 * period boundary, a Concordium that has stalled, two clocks that disagree about which period it
 * is. A happy-path integration test reaches none of them.
 *
 * Nothing converts stake through `Number`. Testnet's committee holds about 2.7e16 microCCD, past
 * `Number.MAX_SAFE_INTEGER`, so a double silently loses the low digits of the one figure whose
 * entire purpose is to be compared against what a node reported.
 */

/** Which reward period an epoch falls in. The bigint companion to `periodOf`, for uint64 epochs. */
export const periodOfEpoch = (epoch: bigint, rewardPeriodEpochs = 24n): bigint =>
  epoch / rewardPeriodEpochs;

/**
 * Two thirds of effective stake, as exactly the predicate `ConcordiumEpochRegistry` applies.
 *
 * Written as the contract's own comparison rather than as a basis-point threshold, because a
 * basis-point proxy and the contract disagree near the boundary and the disagreement is one-sided:
 * `floor(signed * 10000 / total)` reads 6667 for a certificate genuinely above two thirds, so a
 * client gating on `bps > 6667` discards certificates the chain and the contract both accept. The
 * client then looks broken on exactly the certificates that are fine.
 *
 * Basis points are for saying how much signed. They are not for deciding.
 */
export const meetsStakeQuorum = (signedStake: bigint, totalStake: bigint): boolean =>
  totalStake > 0n && signedStake * 3n >= totalStake * 2n;

/** Basis points of stake that signed, for reporting. Exact to the bigint, then narrowed. */
export function stakeBps(signedStake: bigint, totalStake: bigint): number {
  if (totalStake <= 0n) throw new Error("a committee with no stake has no quorum to measure");
  return Number((signedStake * 10_000n) / totalStake);
}

/** What the Arc registry says about itself. All four values are read from the contract. */
export type RegistryView = {
  /** Concordium's epoch as the registry derives it from its own clock. */
  currentEpoch: bigint;
  currentPeriod: bigint;
  /** The highest period the registry holds a committee for. */
  latestPeriod: bigint;
  /** Whether `committees[currentPeriod]` is present, which is what the gate actually reads. */
  currentPeriodPresent: boolean;
};

/**
 * What Concordium says, or that it could not be asked.
 *
 * `reachable: false` is a third answer, not a bad second one. An unreachable node means we do not
 * know whether the committee can be read; reporting that as "the registry is broken" is the
 * failure mode this whole module exists to avoid.
 */
export type ConcordiumView =
  | { reachable: true; finalizedEpoch: bigint }
  | { reachable: false; reason: string };

export type TransitionState = {
  /**
   * `current`             — the gate is open and nothing needs doing.
   * `registrable`         — the gate is shut and the committee for it can be read now.
   * `awaiting-concordium` — the gate is shut and Concordium has not entered the period yet, so
   *                         there is no committee to read. Waiting is the fix, not a redeploy.
   * `awaiting-clock`      — the mirror image: Concordium has entered the next period but Arc's
   *                         derived clock has not, so the committee that can be read belongs to a
   *                         period the registry will not look up yet. Also a wait.
   * `clock-disagreement`  — Concordium's epoch is further ahead of Arc's derived one than any
   *                         boundary explains, which means the epoch duration the registry was
   *                         deployed with is wrong. Nothing downstream of that is trustworthy.
   * `unreachable`         — Concordium could not be asked.
   */
  state:
    | "current"
    | "registrable"
    | "awaiting-concordium"
    | "awaiting-clock"
    | "clock-disagreement"
    | "unreachable";
  /**
   * `ok` nothing to do, `wait` transient and self-resolving, `alarm` needs a person.
   *
   * Separate from `state` because the same state is or is not a problem depending on whether the
   * gate is open. A node we cannot reach while the gate is open costs nothing; the same outage
   * with the gate shut means qualification is refused and cannot be fixed.
   */
  severity: "ok" | "wait" | "alarm";
  /** Whether a certificate for the current period would be accepted at all. */
  gateOpen: boolean;
  periodsBehind: bigint;
  /** The period a committee may be registered for right now, when one may be. */
  registrablePeriod?: bigint;
  /**
   * How far Concordium's last finalized block is from Arc's derived epoch, in epochs. At most one
   * is non-zero.
   *
   * Both directions occur in normal operation and neither is a fault on its own. On Arc testnet
   * Concordium's finalized epoch typically reads one *ahead* of the registry's derived one, which
   * is why a lead is measured rather than treated as a disagreement: calling it one would have
   * raised an alarm for an hour out of every twenty-four, every day, and an alarm that cries wolf
   * daily is worse than no alarm.
   */
  epochsBehind?: bigint;
  epochsAhead?: bigint;
  /** One line, safe to print. Says which of the five it is and why. */
  summary: string;
};

/**
 * Classify where the two chains stand relative to each other.
 *
 * `graceEpochs` is how long Concordium may trail Arc's derived epoch before trailing stops being a
 * boundary blip and starts being a stall. One epoch is generous: Concordium produces blocks
 * continuously, so in normal operation the gap at a boundary is minutes. Beyond the grace, either
 * Concordium has stopped finalizing or the epoch duration the registry was deployed with is wrong,
 * and both want a person rather than another six hours of waiting.
 */
export function classifyTransition(
  registry: RegistryView,
  concordium: ConcordiumView,
  options: { rewardPeriodEpochs?: bigint; graceEpochs?: bigint } = {},
): TransitionState {
  const rpe = options.rewardPeriodEpochs ?? 24n;
  const grace = options.graceEpochs ?? 1n;
  if (rpe <= 0n) throw new Error("a reward period of no epochs has no periods to count");

  const gateOpen = registry.currentPeriodPresent;
  const periodsBehind =
    registry.currentPeriod > registry.latestPeriod
      ? registry.currentPeriod - registry.latestPeriod
      : 0n;
  const base = { gateOpen, periodsBehind };

  if (!concordium.reachable) {
    return {
      ...base,
      state: "unreachable",
      // Which of these it is turns entirely on the gate, and conflating them is how an outage gets
      // reported as a verdict.
      severity: gateOpen ? "wait" : "alarm",
      summary: gateOpen
        ? `Concordium could not be reached (${concordium.reason}); the registry already holds period ${registry.currentPeriod}, so nothing is being refused`
        : `Concordium could not be reached (${concordium.reason}) and the registry holds no committee for period ${registry.currentPeriod}, so every qualification is refused and this cannot be fixed without a node`,
    };
  }

  const concordiumPeriod = periodOfEpoch(concordium.finalizedEpoch, rpe);
  const epochsBehind =
    registry.currentEpoch > concordium.finalizedEpoch
      ? registry.currentEpoch - concordium.finalizedEpoch
      : 0n;
  const epochsAhead =
    concordium.finalizedEpoch > registry.currentEpoch
      ? concordium.finalizedEpoch - registry.currentEpoch
      : 0n;
  const skew = { epochsBehind, epochsAhead };

  // Checked before the gate, because a clock this far out makes every period number downstream
  // untrustworthy: a committee registered under one would be filed where nothing will look it up.
  //
  // Measured in epochs rather than in periods. A lead of one epoch crosses a period boundary once
  // a period and means nothing; a lead of many means `epochDurationMs` is wrong, and that is a
  // deployment error no amount of waiting fixes.
  if (epochsAhead > grace) {
    return {
      ...base,
      ...skew,
      state: "clock-disagreement",
      severity: "alarm",
      summary: `Concordium's last finalized block is ${epochsAhead} epochs ahead of the registry's derived epoch (${concordium.finalizedEpoch} against ${registry.currentEpoch}), past the ${grace}-epoch grace: the registry's epoch duration or era genesis does not match the chain`,
    };
  }

  if (gateOpen) {
    return {
      ...base,
      ...skew,
      state: "current",
      severity: "ok",
      summary: `the registry holds period ${registry.currentPeriod} and Concordium's last finalized block is in period ${concordiumPeriod}`,
    };
  }

  if (concordiumPeriod > registry.currentPeriod) {
    return {
      ...base,
      ...skew,
      state: "awaiting-clock",
      severity: "wait",
      summary: `Concordium has entered period ${concordiumPeriod} but the registry's clock is still in ${registry.currentPeriod}, ${epochsAhead} epoch(s) back; the committee that can be read now belongs to a period the registry will not look up yet`,
    };
  }

  if (concordiumPeriod === registry.currentPeriod) {
    return {
      ...base,
      ...skew,
      state: "registrable",
      severity: "alarm",
      registrablePeriod: registry.currentPeriod,
      summary: `the registry holds no committee for period ${registry.currentPeriod}, which Concordium has entered, so every qualification is refused until one is registered`,
    };
  }

  return {
    ...base,
    ...skew,
    state: "awaiting-concordium",
    severity: epochsBehind <= grace ? "wait" : "alarm",
    summary:
      epochsBehind <= grace
        ? `the reward period boundary has just passed: the registry's clock is in period ${registry.currentPeriod} and Concordium's last finalized block is still in ${concordiumPeriod}, ${epochsBehind} epoch(s) back, so there is no committee to read yet`
        : `Concordium's last finalized block is ${epochsBehind} epochs behind the registry's clock, past the ${grace}-epoch grace: either Concordium has stopped finalizing or the registry's epoch duration is wrong`,
  };
}
