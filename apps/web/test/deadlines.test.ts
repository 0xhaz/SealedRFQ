import { describe, expect, it } from "vitest";
import { PRESETS, applyPreset, checkDeadlines, toLocalInput, toUnix } from "../lib/deadlines.js";

const NOW = 1_800_000_000; // a fixed chain time to measure everything from

describe("datetime round-trip", () => {
  it("survives a round trip through the input format", () => {
    // datetime-local has minute resolution, so compare on the minute.
    const at = NOW - (NOW % 60);
    expect(toUnix(toLocalInput(at))).toBe(at);
  });

  it("returns null for anything unparseable instead of NaN", () => {
    for (const bad of ["", "tomorrow", "2026-13-45T99:99"]) {
      expect(toUnix(bad), bad).toBeNull();
    }
  });
});

describe("checkDeadlines", () => {
  const at = (mins: number) => toLocalInput(NOW + mins * 60);
  /** The pack's closing date, which is an instant and not a field on any form. */
  const BID = NOW + 60 * 60;
  const valid = { reveal: at(120), award: at(180) };

  it("accepts a timetable in the right order", () => {
    expect(checkDeadlines(valid, NOW, BID)).toBeNull();
  });

  it("asks for both when one is blank", () => {
    expect(checkDeadlines({ ...valid, reveal: "" }, NOW, BID)).toMatch(/both dates/i);
  });

  /**
   * The closing date is the pack's, so its refusal names the pack's instrument.
   *
   * This is the one message on this form that must not tell the buyer to fix a field: there is no
   * closing-date field any more. A published deadline moves by addendum, and a message that said
   * "set a later date" would be pointing at an input that does not exist. The clock sentence stays
   * because a device behind the network is still the likelier cause of a surprise here.
   */
  it("rejects a pack whose closing date has already passed on-chain, and names the addendum", () => {
    const msg = checkDeadlines(valid, NOW, NOW - 600);
    expect(msg).toMatch(/already passed/i);
    expect(msg).toMatch(/addendum/i);
    expect(msg).toMatch(/clock/i);
  });

  it("enforces the contract's ordering against the pack's closing date", () => {
    expect(checkDeadlines({ ...valid, reveal: at(30) }, NOW, BID)).toMatch(/after bidding/i);
    expect(checkDeadlines({ ...valid, award: at(90) }, NOW, BID)).toMatch(/after revealing/i);
  });

  it("rejects equal timestamps, which the contract also refuses", () => {
    expect(checkDeadlines({ reveal: at(60), award: at(180) }, NOW, BID)).not.toBeNull();
    expect(checkDeadlines({ reveal: at(120), award: at(120) }, NOW, BID)).not.toBeNull();
  });

  it("is judged against chain time, not the host clock", () => {
    const soon = { reveal: at(10), award: at(20) };
    expect(checkDeadlines(soon, NOW, NOW + 300)).toBeNull();
    // Same inputs, but the chain is an hour ahead: the pack's closing date is now in the past.
    expect(checkDeadlines(soon, NOW + 3600, NOW + 300)).not.toBeNull();
  });
});

describe("presets", () => {
  /**
   * Anchored on the pack's closing date rather than on chain time, which is what the presets now
   * mean: the shape of the clock after bidding closes, not the whole clock.
   *
   * The second loop is the case that made the anchoring necessary. A pack closing in a fortnight
   * with the "48 hours" preset measured from *now* would put revealing eleven days before bidding
   * ended — refused, and reading to a buyer as the preset being broken.
   */
  it("every preset produces a timetable the contract would accept", () => {
    const BID = NOW + 60 * 60;
    for (const p of PRESETS) {
      expect(checkDeadlines(applyPreset(p.offsets, BID), NOW, BID), p.label).toBeNull();
    }
  });

  it("holds for a pack that closes far later than the preset's own bidding window", () => {
    const BID = NOW + 60 * 86_400;
    for (const p of PRESETS) {
      expect(checkDeadlines(applyPreset(p.offsets, BID), NOW, BID), p.label).toBeNull();
    }
  });

  /** The gaps are what a preset carries now, so they are what is preserved. */
  it("keeps each preset's gaps when it slides to the pack's closing date", () => {
    // Minute-aligned, because `toLocalInput` has minute resolution and a fractional minute here
    // would be testing the input format rather than the arithmetic.
    const BID = NOW + 205 * 60;
    for (const p of PRESETS) {
      const { reveal, award } = applyPreset(p.offsets, BID);
      expect(toUnix(reveal), `${p.label} reveal`).toBe(BID + (p.offsets[1] - p.offsets[0]) * 60);
      expect(toUnix(award), `${p.label} award`).toBe(BID + (p.offsets[2] - p.offsets[0]) * 60);
    }
  });

  /**
   * The gap between bidding closing and the award deadline, in reward periods.
   *
   * Concordium's finalization committee is fixed for a 24-hour reward period, and the qualification
   * registry holds one committee per period. Under the fail-closed rule this gap is only hygiene:
   * nothing stale is ever accepted, so a short gap costs nothing.
   *
   * It stops being hygiene the moment anyone reintroduces a grace period at bid. The safety of that
   * design comes entirely from the award re-check happening at least one reward period later, so a
   * timetable with a shorter gap would silently remove the guarantee without anything failing. The
   * removed Demo preset closed bidding twelve minutes after posting, which is how close that is.
   */
  it("leaves at least a reward period between bidding closing and the award deadline", () => {
    const REWARD_PERIOD_MINUTES = 24 * 60;
    for (const p of PRESETS) {
      const gap = p.offsets[2] - p.offsets[0];
      expect(gap, `${p.label}: bid to award`).toBeGreaterThanOrEqual(REWARD_PERIOD_MINUTES);
    }
  });

  it("spans a planned timetable and an urgent one, and nothing shorter", () => {
    const longest = Math.max(...PRESETS.map((p) => p.offsets[0]));
    const shortest = Math.min(...PRESETS.map((p) => p.offsets[0]));
    expect(longest).toBeGreaterThanOrEqual(7 * 1440); // a week or more, for a planned purchase
    expect(shortest).toBeLessThanOrEqual(2 * 1440); // two days or less, for an urgent one
    // The floor. A "Demo" preset used to close bidding twelve minutes after posting, which was
    // fine on testnet and is not on a form that spends real USDC: a supplier who cannot see the
    // tender in time has still paid a real deposit to find that out.
    expect(shortest).toBeGreaterThanOrEqual(60);
  });
});
