import type { Hex } from "viem";
import { describe, expect, it } from "vitest";
import { describeBinding } from "../lib/v2/packBinding";

const h = (c: string) => `0x${c.repeat(64)}` as Hex;
const V1_ROOT = h("a");
const V2_ROOT = h("b");
const OTHER_TENDER_ROOT = h("c");
const versions = [
  { ordinal: 1, manifestRoot: V1_ROOT },
  { ordinal: 2, manifestRoot: V2_ROOT },
];

describe("describeBinding", () => {
  it("separates a root from another tender from an older root of this one", () => {
    expect(describeBinding(OTHER_TENDER_ROOT, versions).match).toBe("unknown");
    expect(describeBinding(V1_ROOT, versions).match).toBe("stale");
  });
  it("reports the latest root as current regardless of list order", () => {
    expect(describeBinding(V2_ROOT, versions).match).toBe("current");
    expect(describeBinding(V2_ROOT, [...versions].reverse()).match).toBe("current");
  });
  it("names the ordinal a stale bid was priced against", () => {
    expect(describeBinding(V1_ROOT, versions).detail).toMatch(/version 1/);
    expect(describeBinding(V1_ROOT, versions).detail).toMatch(/version 2/);
  });
  it("reports a bid carrying no root as absent rather than unknown", () => {
    for (const none of [null, undefined, ""]) {
      expect(describeBinding(none as unknown as Hex, versions).match).toBe("absent");
    }
    expect(describeBinding(null, []).match).toBe("absent");
  });
  it("says what a buyer may do about a stale bid, rather than rejecting it", () => {
    // Staleness is a commercial decision, not an automatic refusal.
    const d = describeBinding(V1_ROOT, versions).detail;
    expect(d).not.toMatch(/rejected/i);
    expect(d).toMatch(/accept/);
  });
  it("treats a root differing only in case as the same root", () => {
    expect(describeBinding(`0x${"B".repeat(64)}` as Hex, versions).match).toBe("current");
    expect(
      describeBinding(V1_ROOT, [
        { ordinal: 1, manifestRoot: `0x${"A".repeat(64)}` as Hex },
        { ordinal: 2, manifestRoot: V2_ROOT },
      ]).match,
    ).toBe("stale");
  });
  it("reports a tender with no published pack as no-pack, not as an unknown root", () => {
    expect(describeBinding(V1_ROOT, []).match).toBe("no-pack");
    // Presenting nothing is still absent, even against a tender with no pack.
    expect(describeBinding(null, []).match).toBe("absent");
  });
  it("refuses to judge a version list it could not fully read, rather than dropping rows", () => {
    const badRoot = { ordinal: 3, manifestRoot: undefined as unknown as Hex };
    const badOrdinal = { ordinal: Number.NaN, manifestRoot: V1_ROOT };
    for (const list of [
      [badRoot],
      [...versions, badRoot],
      [badOrdinal, ...versions],
      [null as never, ...versions],
      undefined as unknown as typeof versions,
    ]) {
      // Whatever the bid presents: a bid for the newest version must not read stale or unknown.
      for (const root of [V2_ROOT, V1_ROOT, OTHER_TENDER_ROOT]) {
        expect(describeBinding(root, list).match).toBe("unreadable");
      }
      // ...and no-pack means exactly "no versions", never "could not read them".
      expect(describeBinding(V2_ROOT, list).match).not.toBe("no-pack");
    }
    expect(describeBinding(null, [badRoot]).match).toBe("absent");
  });
  it("treats a hole in a sparse array as an unreadable row, not a skipped one", () => {
    // A real hole (index 0 never assigned), not an explicit undefined.
    const sparse: Array<{ ordinal: number; manifestRoot: Hex }> = new Array(2);
    sparse[1] = { ordinal: 2, manifestRoot: V2_ROOT };
    expect(0 in sparse).toBe(false);
    for (const root of [V2_ROOT, V1_ROOT, OTHER_TENDER_ROOT]) {
      expect(describeBinding(root, sparse).match).toBe("unreadable");
    }
  });
  it("judges a malformed stored root unreadable, though a malformed presented root is only unknown", () => {
    // Tender-side corruption must not make a bid for the real newest version read stale or unknown.
    const corrupt = [
      { ordinal: 1, manifestRoot: V1_ROOT },
      { ordinal: 2, manifestRoot: `0x${"b".repeat(63)}` as Hex },
    ];
    expect(describeBinding(V2_ROOT, corrupt).match).toBe("unreadable");
    expect(describeBinding(V1_ROOT, [{ ordinal: 1, manifestRoot: "nonsense" as Hex }]).match).toBe(
      "unreadable",
    );
    // Bid-side: the same wrong shape on the presented root is an honest unknown.
    expect(describeBinding(`0x${"b".repeat(63)}` as Hex, versions).match).toBe("unknown");
  });
  it("treats a coercible object as a stored root as unreadable, without throwing", () => {
    // [root] and new String(root) both pass the hex regex by coercion; only the typeof check stops
    // them. The array would otherwise throw inside matchManifest. The String object is pinned too:
    // it would merely work, but "only a primitive string is a root" is the rule, not an accident.
    for (const coercible of [[V2_ROOT], new String(V2_ROOT)]) {
      const rows = [
        { ordinal: 1, manifestRoot: V1_ROOT },
        { ordinal: 2, manifestRoot: coercible as unknown as Hex },
      ];
      for (const root of [V2_ROOT, V1_ROOT, OTHER_TENDER_ROOT]) {
        expect(() => describeBinding(root, rows)).not.toThrow();
        expect(describeBinding(root, rows).match).toBe("unreadable");
      }
    }
  });
  it("does not throw on a malformed presented root", () => {
    expect(describeBinding("0xabc" as Hex, versions).match).toBe("unknown");
    expect(describeBinding(123 as unknown as Hex, versions).match).toBe("unknown");
  });
  it("matches a stale root presented in another case and still names its version", () => {
    const r = describeBinding(`0x${"A".repeat(64)}` as Hex, versions);
    expect(r.match).toBe("stale");
    expect(r.detail).toMatch(/version 1/);
    expect(r.detail).not.toMatch(/undefined/);
  });
  it("gives the same answer for duplicate roots whatever the list order", () => {
    const dup = [
      { ordinal: 1, manifestRoot: V1_ROOT },
      { ordinal: 3, manifestRoot: V1_ROOT },
    ];
    expect(describeBinding(V1_ROOT, dup).match).toBe("current");
    expect(describeBinding(V1_ROOT, [...dup].reverse()).match).toBe("current");
  });

  describe("wording, checked as properties of what the buyer reads", () => {
    // A function, not a value: built eagerly, a throw in describeBinding would error the whole file
    // with no test named. Each test builds its own verdicts, so a failure is attributed to a rule.
    const results = () => ({
      current: describeBinding(V2_ROOT, versions),
      stale: describeBinding(V1_ROOT, versions),
      unknown: describeBinding(OTHER_TENDER_ROOT, versions),
      absent: describeBinding(null, versions),
      "no-pack": describeBinding(V1_ROOT, []),
      unreadable: describeBinding(V1_ROOT, [
        { ordinal: 1, manifestRoot: undefined as unknown as Hex },
      ]),
    });
    // Words that refuse or accuse. Staleness and the rest are the buyer's call, not an automatic refusal.
    const ACCUSES =
      /reject|disqualif|fraud|forg|tamper|cheat|dishonest|misconduct|invalid|improper|blame|at fault/i;
    // Schema vocabulary a procurement officer has not read.
    const JARGON = /ordinal|manifest|root|hash|sha-?256|0x/i;

    it("each verdict returns its own verdict, with a substantive heading and detail", () => {
      for (const [verdict, r] of Object.entries(results())) {
        expect(r.match).toBe(verdict);
        expect(r.heading.trim().length).toBeGreaterThanOrEqual(15);
        expect(r.detail.trim().split(/\s+/).length).toBeGreaterThanOrEqual(12);
      }
    });
    it("no two verdicts share a heading or a detail", () => {
      const all = Object.values(results());
      expect(new Set(all.map((r) => r.heading)).size).toBe(all.length);
      expect(new Set(all.map((r) => r.detail)).size).toBe(all.length);
    });
    it("no verdict refuses or accuses, and none uses schema jargon", () => {
      for (const r of Object.values(results())) {
        expect(`${r.heading} ${r.detail}`).not.toMatch(ACCUSES);
        expect(`${r.heading} ${r.detail}`).not.toMatch(JARGON);
      }
    });
    it("no-pack, unreadable, current and stale never call a document different, damaged or mismatched", () => {
      // Those words are fair for unknown (a root answering something else) and absent ("not evidence of
      // different documents"), so only the verdicts that say nothing about the bid's documents are held to it.
      const r = results();
      for (const v of [r.current, r.stale, r["no-pack"], r.unreadable]) {
        expect(`${v.heading} ${v.detail}`).not.toMatch(/different|damaged|mismatch/i);
      }
    });
    it("each heading belongs to its verdict", () => {
      const r = results();
      expect(r.current.heading).toMatch(/current/i);
      expect(r.stale.heading).toMatch(/earlier/i);
      expect(r.unknown.heading).toMatch(/does not match/i);
      expect(r.absent.heading).toMatch(/no document reference/i);
      expect(r["no-pack"].heading).toMatch(/no published/i);
      expect(r.unreadable.heading).toMatch(/could not be read/i);
    });
    it("current and stale name the version the bid answered; stale also names the current one", () => {
      expect(results().current.detail).toMatch(/version 2\b/);
      expect(results().stale.detail).toMatch(/version 1\b/);
      expect(results().stale.detail).toMatch(/version 2\b/);
    });
    it("stale leaves the choice with the buyer by offering several courses", () => {
      // The options are named by their verbs; a rewording that keeps three courses needs these updated.
      const options = [/accept/i, /re-?confirm/i, /set (it )?aside|disregard/i].filter((o) =>
        o.test(results().stale.detail),
      );
      expect(options.length).toBeGreaterThanOrEqual(2);
      // Carried over from the original brief test: accepting the bid must stay on the table.
      expect(results().stale.detail).toMatch(/accept/i);
    });
    it("unknown and absent point the buyer at the bidder; absent says it is not evidence of a different document", () => {
      expect(results().unknown.detail).toMatch(/bidder/i);
      expect(results().absent.detail).toMatch(/bidder/i);
      // Pinned phrase, deliberately: this is the whole point of absent versus unknown.
      expect(results().absent.detail).toMatch(/not evidence/i);
    });
    it("no-pack and unreadable are about the tender, and tell the buyer nothing to do to the bid", () => {
      for (const r of [results()["no-pack"], results().unreadable]) {
        expect(r.detail).toMatch(/tender|record/i);
        expect(r.detail).not.toMatch(/check with|ask the|before relying/i);
        expect(r.detail).toMatch(/not a finding about the bid/i);
      }
      expect(results()["no-pack"].detail).toMatch(/no published version/i);
      expect(results().unreadable.detail).toMatch(/could not be read/i);
      expect(results().unreadable.detail).toMatch(/does not mean no documents were published/i);
      expect(results()["no-pack"].detail).not.toMatch(/could not be read/i);
    });
  });
});
