import { describe, expect, it } from "vitest";
import { type PackFile, buildManifest, manifestRoot, matchManifest } from "../src/packManifest.js";

const h = (c: string) => `0x${c.repeat(64)}` as const;
const base = {
  requestId: "req-1",
  ordinal: 1,
  deadlineAt: "2026-12-01T00:00:00.000Z",
  rubricHash: h("c"),
};
const a: PackFile = { filename: "spec.pdf", contentSha256: h("a"), kind: "reference" };
const b: PackFile = { filename: "boq.xlsx", contentSha256: h("b"), kind: "returnable" };

describe("pack manifest", () => {
  it("sorts by content hash so file order does not change the root", () => {
    expect(manifestRoot(buildManifest({ ...base, files: [a, b] }))).toBe(
      manifestRoot(buildManifest({ ...base, files: [b, a] })),
    );
  });

  it("keeps both entries when two files share bytes", () => {
    // Deduplication is a storage property. A pack that lists one filename has lost a document.
    const m = buildManifest({
      ...base,
      files: [
        { ...a, filename: "spec.pdf" },
        { ...a, filename: "annex.pdf" },
      ],
    });
    expect(m.files).toHaveLength(2);
    expect(m.files.map((f) => f.filename)).toEqual(["annex.pdf", "spec.pdf"]);
  });

  it("gives the same root whichever order identical-byte files are listed in", () => {
    const x = { ...a, filename: "spec.pdf" };
    const y = { ...a, filename: "annex.pdf" };
    expect(manifestRoot(buildManifest({ ...base, files: [x, y] }))).toBe(
      manifestRoot(buildManifest({ ...base, files: [y, x] })),
    );
  });

  it("does not mutate the caller's array", () => {
    const files = [b, a];
    buildManifest({ ...base, files });
    expect(files).toEqual([b, a]);
  });

  it("changes the root when the deadline changes and nothing else does", () => {
    const files = [a, b];
    expect(manifestRoot(buildManifest({ ...base, files }))).not.toBe(
      manifestRoot(buildManifest({ ...base, files, deadlineAt: "2026-12-02T00:00:00.000Z" })),
    );
  });

  it("changes the root when the rubric changes and nothing else does", () => {
    const files = [a, b];
    expect(manifestRoot(buildManifest({ ...base, files }))).not.toBe(
      manifestRoot(buildManifest({ ...base, files, rubricHash: h("d") })),
    );
  });

  it("reads the newest root as current, an older one as stale, anything else as unknown", () => {
    const R1 = h("1");
    const R2 = h("2");
    const roots = [
      { ordinal: 1, root: R1 },
      { ordinal: 2, root: R2 },
    ];
    expect(matchManifest(R2, roots)).toBe("current");
    expect(matchManifest(R1, roots)).toBe("stale");
    expect(matchManifest(h("f"), roots)).toBe("unknown");
  });

  it("decides current by highest ordinal, not by array position", () => {
    const R1 = h("1");
    const R2 = h("2");
    const roots = [
      { ordinal: 2, root: R2 },
      { ordinal: 1, root: R1 },
    ];
    expect(matchManifest(R2, roots)).toBe("current");
    expect(matchManifest(R1, roots)).toBe("stale");
  });

  it("is unknown when there are no roots at all", () => {
    expect(matchManifest(h("1"), [])).toBe("unknown");
  });
});
