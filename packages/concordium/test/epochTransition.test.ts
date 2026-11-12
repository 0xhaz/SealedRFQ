import { describe, expect, it } from "vitest";
import {
  type ConcordiumView,
  type RegistryView,
  classifyTransition,
  meetsStakeQuorum,
  periodOfEpoch,
  stakeBps,
} from "../src/epochTransition.js";

/**
 * The transitions, which is where this client can actually be wrong.
 *
 * None of these can be arranged against a live chain on demand — you cannot ask Concordium to be
 * halfway through a reward period boundary, or to stall, or to disagree with Arc about what time
 * it is. So both chains' views are arguments and every case is a table entry.
 */

/** The registry's view, overridable per case. Period 271 of a 24-epoch reward period. */
const reg = (over: Partial<RegistryView> = {}): RegistryView => ({
  currentEpoch: 6504n,
  currentPeriod: 271n,
  latestPeriod: 271n,
  currentPeriodPresent: true,
  ...over,
});

const ccd = (finalizedEpoch: bigint): ConcordiumView => ({ reachable: true, finalizedEpoch });

describe("the two-thirds stake quorum", () => {
  /**
   * The figure that broke before, and the reason this is bigint throughout.
   *
   * Testnet's committee holds about 2.7e16 microCCD, which is past `Number.MAX_SAFE_INTEGER`. A
   * double drops the low digits of the one number whose whole purpose is comparison, and it drops
   * them without complaining.
   */
  const TESTNET_TOTAL = 27_123_456_789_012_345n;

  it("works on a total stake past Number.MAX_SAFE_INTEGER", () => {
    expect(TESTNET_TOTAL > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    // Exactly two thirds, plus one microCCD, which a double cannot see at this magnitude.
    const twoThirds = (TESTNET_TOTAL * 2n) / 3n;
    expect(meetsStakeQuorum(twoThirds + 1n, TESTNET_TOTAL)).toBe(true);
    // And the same figure one microCCD short, which is below quorum and must be refused.
    expect(meetsStakeQuorum(twoThirds - 1n, TESTNET_TOTAL)).toBe(false);
  });

  it("separates two totals that collapse to the same double", () => {
    // Above 2^54 a double can only represent every fourth integer, so these two committee totals
    // are indistinguishable once either passes through one — and the right answer differs.
    const smaller = 27_123_456_789_012_342n;
    const larger = 27_123_456_789_012_345n;
    expect(Number(smaller)).toBe(Number(larger));

    const signed = 18_082_304_526_008_228n;
    expect(meetsStakeQuorum(signed, smaller)).toBe(true);
    expect(meetsStakeQuorum(signed, larger)).toBe(false);
    // And both read 6666 bps, so the old basis-point gate refused the one that was above quorum
    // while giving the same figure for the one that was below it.
    expect(stakeBps(signed, smaller)).toBe(6_666);
    expect(stakeBps(signed, larger)).toBe(6_666);
  });

  /**
   * The mismatch that made the client stricter than the chain.
   *
   * `floor(signed * 10000 / total)` reads 6667 for a certificate genuinely above two thirds, so a
   * client gating on `bps > 6667` threw away certificates the contract accepts, and did it on the
   * certificates nearest the real threshold rather than at random.
   */
  it("accepts what the contract accepts, where the basis-point proxy did not", () => {
    const total = 300_000n;
    const signed = 200_010n; // 66.67% exactly: above two thirds.
    expect(stakeBps(signed, total)).toBe(6_667);
    expect(signed * 3n >= total * 2n).toBe(true);
    expect(meetsStakeQuorum(signed, total)).toBe(true);
  });

  it("accepts exactly two thirds, as the contract's comparison does", () => {
    // `signedStake * 3 < totalStake * 2` reverts, so equality passes. Matching it exactly is the
    // point: two rules mean two chances to apply the wrong one.
    expect(meetsStakeQuorum(2n, 3n)).toBe(true);
    expect(meetsStakeQuorum(200_000n, 300_000n)).toBe(true);
    expect(meetsStakeQuorum(199_999n, 300_000n)).toBe(false);
  });

  it("refuses a committee with no stake rather than dividing by zero", () => {
    expect(meetsStakeQuorum(0n, 0n)).toBe(false);
    expect(() => stakeBps(1n, 0n)).toThrow(/no stake/);
  });
});

describe("periods from epochs", () => {
  it("agrees with the contract's integer division on a uint64 epoch", () => {
    expect(periodOfEpoch(5865n)).toBe(244n);
    expect(periodOfEpoch(5879n)).toBe(244n);
    expect(periodOfEpoch(5880n)).toBe(245n);
    // Past 2^53, where the number-based `periodOf` would be lying.
    const big = 2n ** 60n + 25n;
    expect(periodOfEpoch(big)).toBe(big / 24n);
  });
});

describe("a registry that is current", () => {
  it("says so and asks for nothing", () => {
    const s = classifyTransition(reg(), ccd(6504n));
    expect(s.state).toBe("current");
    expect(s.severity).toBe("ok");
    expect(s.gateOpen).toBe(true);
    expect(s.periodsBehind).toBe(0n);
  });
});

describe("the reward period boundary", () => {
  /**
   * The case the automation got wrong: Arc's clock ticks into the new period before Concordium has
   * finalized a block in it, so there is no committee to read. Nothing is broken, nobody should be
   * woken, and the previous code exited non-zero with a message about clocks disagreeing.
   */
  it("is a wait, not a failure, when Concordium has not entered the period yet", () => {
    const s = classifyTransition(
      reg({
        currentEpoch: 6528n,
        currentPeriod: 272n,
        latestPeriod: 271n,
        currentPeriodPresent: false,
      }),
      ccd(6527n),
    );
    expect(s.state).toBe("awaiting-concordium");
    expect(s.severity).toBe("wait");
    expect(s.gateOpen).toBe(false);
    expect(s.periodsBehind).toBe(1n);
    expect(s.epochsBehind).toBe(1n);
    expect(s.registrablePeriod).toBeUndefined();
    expect(s.summary).toMatch(/no committee to read yet/);
  });

  it("becomes an alarm once Concordium trails past the grace", () => {
    // Nine epochs into the period and Concordium's last finalized block is still in the old one:
    // that is a stall or a wrong epoch duration, not a boundary.
    const s = classifyTransition(
      reg({
        currentEpoch: 6536n,
        currentPeriod: 272n,
        latestPeriod: 271n,
        currentPeriodPresent: false,
      }),
      ccd(6527n),
    );
    expect(s.state).toBe("awaiting-concordium");
    expect(s.severity).toBe("alarm");
    expect(s.epochsBehind).toBe(9n);
    expect(s.summary).toMatch(/stopped finalizing|epoch duration/);
  });

  it("is registrable, and an alarm, once Concordium is in the period and nobody has acted", () => {
    const s = classifyTransition(
      reg({
        currentEpoch: 6530n,
        currentPeriod: 272n,
        latestPeriod: 271n,
        currentPeriodPresent: false,
      }),
      ccd(6529n),
    );
    expect(s.state).toBe("registrable");
    expect(s.severity).toBe("alarm");
    expect(s.registrablePeriod).toBe(272n);
    expect(s.summary).toMatch(/every qualification is refused/);
  });

  it("stays ok when the gate is open even though Concordium trails the clock", () => {
    // Just past the boundary with the new period already registered: Concordium being an epoch
    // back is then irrelevant, and treating it as a problem would alarm on every successful day.
    const s = classifyTransition(
      reg({ currentEpoch: 6528n, currentPeriod: 272n, latestPeriod: 272n }),
      ccd(6527n),
    );
    expect(s.state).toBe("current");
    expect(s.severity).toBe("ok");
  });

  it("honours a wider grace when one is given", () => {
    const view = reg({
      currentEpoch: 6531n,
      currentPeriod: 272n,
      latestPeriod: 271n,
      currentPeriodPresent: false,
    });
    expect(classifyTransition(view, ccd(6527n)).severity).toBe("alarm");
    expect(classifyTransition(view, ccd(6527n), { graceEpochs: 4n }).severity).toBe("wait");
  });
});

describe("Concordium ahead of the registry's derived clock", () => {
  /**
   * The steady state on Arc testnet, measured: Concordium's last finalized epoch reads 6567 while
   * the registry derives 6566. A classifier that called a one-epoch lead a clock disagreement
   * alarmed for an hour out of every twenty-four, which is how an alarm stops being read.
   */
  it("is normal while it is within the grace", () => {
    const s = classifyTransition(reg({ currentEpoch: 6566n }), ccd(6567n));
    expect(s.state).toBe("current");
    expect(s.severity).toBe("ok");
    expect(s.epochsAhead).toBe(1n);
    expect(s.epochsBehind).toBe(0n);
  });

  /**
   * The same one-epoch lead across a period boundary: Concordium is in the next period, the
   * registry's clock is not, and the committee that can be read belongs to a period the registry
   * will not look up. Registering it under the registry's own period number would file it where
   * nothing ever looks — so this refuses, but it waits rather than paging anyone.
   */
  it("is a wait, not an alarm, when the lead crosses a period boundary", () => {
    const s = classifyTransition(
      reg({
        currentEpoch: 6527n,
        currentPeriod: 271n,
        latestPeriod: 271n,
        currentPeriodPresent: false,
      }),
      ccd(6528n),
    );
    expect(s.state).toBe("awaiting-clock");
    expect(s.severity).toBe("wait");
    expect(s.gateOpen).toBe(false);
    expect(s.registrablePeriod).toBeUndefined();
    expect(s.summary).toMatch(/will not look up yet/);
  });

  /**
   * A lead no boundary explains. `epochDurationMs` is immutable in the registry, so this is a
   * deployment error rather than something that resolves on its own, and everything downstream of
   * it — which period it is, whether a certificate is recent — is derived from the wrong clock.
   */
  it("is an alarm once the lead is past any boundary explanation", () => {
    const s = classifyTransition(reg({ currentEpoch: 6504n }), ccd(6530n));
    expect(s.state).toBe("clock-disagreement");
    expect(s.severity).toBe("alarm");
    expect(s.epochsAhead).toBe(26n);
    expect(s.summary).toMatch(/epoch duration or era genesis/);
  });

  it("outranks an open gate, because the next registration would be filed wrongly", () => {
    const s = classifyTransition(
      reg({ currentEpoch: 6504n, currentPeriodPresent: true }),
      ccd(6530n),
    );
    expect(s.state).toBe("clock-disagreement");
    expect(s.gateOpen).toBe(true);
  });
});

describe("a node that cannot be reached", () => {
  const down: ConcordiumView = { reachable: false, reason: "DEADLINE_EXCEEDED" };

  /** "We could not ask" is not "the answer is no", and the gate decides which of the two it costs. */
  it("costs nothing while the gate is open", () => {
    const s = classifyTransition(reg(), down);
    expect(s.state).toBe("unreachable");
    expect(s.severity).toBe("wait");
    expect(s.gateOpen).toBe(true);
    expect(s.summary).toMatch(/nothing is being refused/);
  });

  it("is an alarm when the gate is shut, because it cannot then be opened", () => {
    const s = classifyTransition(reg({ currentPeriodPresent: false, latestPeriod: 270n }), down);
    expect(s.state).toBe("unreachable");
    expect(s.severity).toBe("alarm");
    expect(s.gateOpen).toBe(false);
    expect(s.summary).toMatch(/cannot be fixed without a node/);
  });

  it("never reports a stale registry as a current one", () => {
    // The single worst defect available here, so it is asserted directly rather than implied.
    for (const present of [true, false]) {
      const s = classifyTransition(reg({ currentPeriodPresent: present }), down);
      expect(s.gateOpen).toBe(present);
      expect(s.state).not.toBe("current");
    }
  });
});

describe("the classifier's own arguments", () => {
  it("refuses a reward period of no epochs rather than dividing by zero", () => {
    expect(() => classifyTransition(reg(), ccd(6504n), { rewardPeriodEpochs: 0n })).toThrow(
      /no epochs/,
    );
  });

  it("reports how many periods behind, so the gap is a number and not an inference", () => {
    const s = classifyTransition(
      reg({
        currentEpoch: 6600n,
        currentPeriod: 275n,
        latestPeriod: 271n,
        currentPeriodPresent: false,
      }),
      ccd(6599n),
    );
    expect(s.periodsBehind).toBe(4n);
  });
});
