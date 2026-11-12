import { describe, expect, it } from "vitest";
import {
  PRIVATE_POLICY,
  type TenderPolicy,
  checkDeadlineMove,
  earliestLawfulDeadline,
} from "../src/tenderPolicy.js";

const NOW = new Date("2026-11-13T09:00:00.000Z");
const EARLIER = new Date("2026-12-01T00:00:00.000Z");
const LATER = new Date("2026-12-15T00:00:00.000Z");

// Built inline: it exists only to show a regulated regime is a new entry, not a code change.
const example: TenderPolicy = { ...PRIVATE_POLICY, id: "example", minTenderDays: 30 };

describe("tenderPolicy", () => {
  it("ships the private regime with no statutory timing", () => {
    expect(PRIVATE_POLICY).toEqual({
      id: "private",
      minTenderDays: null,
      allowsEarlierDeadline: false,
      requiresExtensionOnLateAnswerDays: null,
    });
  });

  it("sets no minimum under the private policy", () => {
    expect(earliestLawfulDeadline(PRIVATE_POLICY, NOW)).toBeNull();
  });

  it("applies a minimum when a policy declares one", () => {
    // 30 days from 13 Nov crosses a month boundary, so a wrong unit or a no-op both fail.
    expect(earliestLawfulDeadline(example, NOW)).toEqual(new Date("2026-12-13T09:00:00.000Z"));
  });

  it("refuses a deadline that moves earlier, under every policy", () => {
    for (const policy of [PRIVATE_POLICY, example]) {
      const r = checkDeadlineMove(policy, LATER, EARLIER);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/earlier/i);
    }
  });

  it("refuses an earlier move by a single millisecond", () => {
    const r = checkDeadlineMove(PRIVATE_POLICY, LATER, new Date(LATER.getTime() - 1));
    expect(r.ok).toBe(false);
  });

  it("allows a deadline that moves later", () => {
    expect(checkDeadlineMove(PRIVATE_POLICY, EARLIER, LATER)).toEqual({ ok: true });
  });

  it("refuses a move to the same instant, which is not a change", () => {
    const r = checkDeadlineMove(PRIVATE_POLICY, EARLIER, new Date(EARLIER.getTime()));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/same|unchanged|not a change/i);
  });

  it("refuses an invalid starting deadline too", () => {
    expect(checkDeadlineMove(PRIVATE_POLICY, new Date("nope"), LATER).ok).toBe(false);
  });

  it("refuses an earlier move even if a policy loaded as data claims to allow it", () => {
    const loose = { ...PRIVATE_POLICY, allowsEarlierDeadline: true } as unknown as TenderPolicy;
    expect(checkDeadlineMove(loose, LATER, EARLIER).ok).toBe(false);
  });

  it("throws on an invalid dispatch time rather than returning an Invalid Date", () => {
    expect(() => earliestLawfulDeadline(example, new Date("nope"))).toThrow(RangeError);
  });

  it("refuses an invalid date rather than letting NaN comparisons pass it", () => {
    expect(checkDeadlineMove(PRIVATE_POLICY, EARLIER, new Date("nope")).ok).toBe(false);
  });
});
