import { describe, expect, it } from "vitest";
import { listDocs, readDoc } from "../lib/docs";
import { QUALIFICATION_POLICY } from "../lib/v2/qualification";

describe("docs index", () => {
  const docs = listDocs();

  it("finds the repository's documentation", () => {
    const slugs = docs.map((d) => d.slug);
    expect(slugs).toContain("how-it-works");
    expect(slugs).toContain("for-buyers");
    expect(slugs).toContain("for-suppliers");
  });

  it("orders for someone arriving cold, not alphabetically", () => {
    const slugs = docs.map((d) => d.slug);
    expect(slugs[0]).toBe("how-it-works");
    expect(slugs.indexOf("for-buyers")).toBeLessThan(slugs.indexOf("verifying-a-decision"));
  });

  it("publishes only what is named, so a contributor note cannot leak into the app", () => {
    const slugs = docs.map((d) => d.slug);
    expect(slugs).not.toContain("architecture");
    expect(slugs).not.toContain("techstack");
    expect(readDoc("architecture")).toBeNull();
    // The workplan lives in docs/ too and must never be served: it carries deployment notes, a
    // compromised wallet address and the reasoning behind unreleased policy decisions. The
    // allowlist already prevents it; this is here so that adding it is a failing test rather than
    // a quiet publication.
    expect(slugs).not.toContain("workplan");
    expect(readDoc("workplan")).toBeNull();
  });

  it("gives every page a title and a summary line", () => {
    for (const d of docs) {
      expect(d.title.length).toBeGreaterThan(3);
      expect(d.title.startsWith("#")).toBe(false);
      expect(d.summary).not.toMatch(/^[#>\-*|`]/);
    }
  });

  it("serves the lifecycle diagram from this app, not from a repository path", () => {
    // The file lives once, under apps/web/public/diagrams, and the markdown points at it by its
    // repository path so GitHub renders it too. In a browser that path is meaningless, so it has
    // to become the route Next serves. A broken image here would be silent.
    const html = readDoc("how-it-works")?.html ?? "";
    expect(html).toContain('src="/diagrams/tender-flow.svg"');
    expect(html).not.toContain("apps/web/public");
    // The picture carries the whole lifecycle; without real alt text that is lost to anyone who
    // cannot see it, and to anyone reading with images off.
    const alt = html.match(/<img[^>]*alt="([^"]*)"/)?.[1] ?? "";
    expect(alt.length).toBeGreaterThan(200);
    expect(alt).toMatch(/cannot award/i);
  });

  it("publishes the field-by-field form guide, and links to it from the buyers page", () => {
    // Added because the buyer-facing hints say what a field is, not how to choose a value; a
    // first-time buyer needs the second and it is easy to publish the file and forget the link.
    const slugs = listDocs().map((d) => d.slug);
    expect(slugs).toContain("filling-in-the-form");
    expect(readDoc("for-buyers")?.html ?? "").toContain("/docs/filling-in-the-form");
  });
});

describe("readDoc", () => {
  it("renders markdown to markup, not to escaped text", () => {
    const doc = readDoc("how-it-works");
    expect(doc).not.toBeNull();
    expect(doc?.html).toContain("<h2>");
    expect(doc?.html).not.toContain("## ");
  });

  it("drops the H1, which the page renders itself", () => {
    // Two titles would read as a mistake.
    expect(readDoc("how-it-works")?.html).not.toContain("<h1>");
  });

  it("points a relative link at something a browser can open", () => {
    // These files are also read on GitHub, so they link to source with repository-relative paths.
    // In the browser those resolve against the current route and 404.
    //
    // Every published page, not just this one. It checked `for-buyers` alone until a new page
    // arrived carrying its own cross-links, which is exactly the case a single-page check cannot
    // see: a broken link renders as a link and says nothing.
    for (const { slug } of listDocs()) {
      const html = readDoc(slug)?.html ?? "";
      const relative = html.match(/href="(?!https?:|\/|#|mailto:)[^"]+"/g) ?? [];
      expect(relative, `${slug}: unrewritten links would 404: ${relative.join(", ")}`).toHaveLength(
        0,
      );
    }
  });

  it("resolves a cross-link between two docs to a page that exists", () => {
    // The rewriter turns `foo.md` into `/docs/foo` whether or not `foo` is published, so a link to
    // an unpublished contributor note becomes a confident link to a 404.
    const published = new Set(listDocs().map((d) => d.slug));
    for (const { slug } of listDocs()) {
      const html = readDoc(slug)?.html ?? "";
      for (const m of html.matchAll(/href="\/docs\/([a-z0-9-]+)"/g)) {
        expect(published, `${slug} links to /docs/${m[1]}, which is not published`).toContain(m[1]);
      }
    }
  });

  it("refuses a slug that tries to leave the docs directory", () => {
    // The slug arrives from a URL. Without this it addresses any file the process can read.
    expect(readDoc("../../../etc/passwd")).toBeNull();
    expect(readDoc("../README")).toBeNull();
    expect(readDoc("foo/bar")).toBeNull();
    expect(readDoc("")).toBeNull();
  });

  it("returns null for a page that does not exist, rather than throwing", () => {
    expect(readDoc("not-a-real-page")).toBeNull();
  });
});

/**
 * The identity guide, and the drift it was written to fix.
 *
 * WHY IT EXISTS. For five weeks the six published docs described sealed bidding, scoring, award
 * and milestone payment without mentioning Concordium once, on a deployment where a buyer can
 * require an on-chain eligibility check before a bid is accepted. Worse than the silence,
 * `verifying-a-decision` told readers in so many words that identity here "is a wallet address
 * and a signature" — a sentence that had become false, in the one document whose whole purpose is
 * that its claims can be checked.
 *
 * WHAT THESE GUARD. The guarantee and its four limits travel together or the page overclaims, and
 * an overclaim in documentation is invisible: nothing breaks and no test goes red while the page
 * says something untrue. Each limit is asserted here so a later tightening of the prose cannot
 * quietly drop one, the same contract `test/whoCanBid.test.ts` holds over the landing section.
 *
 * The country list is pinned to `QUALIFICATION_POLICY` rather than restated, because a document
 * repeating a policy it does not import is a document that drifts the first time the policy
 * changes. Which is how this suite got here.
 */
describe("the identity guide", () => {
  const SLUG = "proving-who-may-bid";

  /*
   * Whitespace collapsed, because these files are hard-wrapped at 100 columns and the wrap lands
   * wherever the sentence happens to reach it. The first version of the deposit assertion below
   * went red on "keeps\nthe deposit" — a claim that was on the page, in a test that was reading
   * the line breaks. What is being asserted is what the page says, never how it is laid out.
   */
  const text = (slug: string) => (readDoc(slug)?.html ?? "").replace(/\s+/g, " ");

  it("is published", () => {
    expect(listDocs().map((d) => d.slug)).toContain(SLUG);
  });

  it("sits with the supplier's half, before the verification page", () => {
    // Eligibility is settled while the tender is open, so it reads after the two party guides and
    // before the page about checking a decision that has already been made.
    const slugs = listDocs().map((d) => d.slug);
    expect(slugs.indexOf("for-suppliers")).toBeLessThan(slugs.indexOf(SLUG));
    expect(slugs.indexOf(SLUG)).toBeLessThan(slugs.indexOf("verifying-a-decision"));
  });

  it("lists exactly the countries the policy accepts", () => {
    const html = text(SLUG);
    for (const c of QUALIFICATION_POLICY.allowedCountries) {
      expect(html, `${c} is in the policy and not on the page`).toContain(`<code>${c}</code>`);
    }
    // And nothing the policy does not accept, which is the half a copy edit gets wrong.
    const listed = [...html.matchAll(/<code>([A-Z]{2})<\/code>/g)].map((m) => m[1]);
    expect([...new Set(listed)].sort()).toEqual([...QUALIFICATION_POLICY.allowedCountries].sort());
  });

  it("keeps all four limits on the page", () => {
    const html = text(SLUG);
    // The testnet issuer checks nothing, and saying otherwise is the single most tempting
    // sentence in a document about an identity check.
    expect(html).toMatch(/identity provider 0 on concordium testnet is the test issuer/i);
    expect(html).toMatch(/attests without checking/i);
    // The proof is about the person signing, not about the company's standing.
    expect(html).toMatch(/attribute of the person signing/i);
    expect(html).toMatch(/trading/i);
    expect(html).toMatch(/solvent/i);
    // The nullifier's secret is held off-chain, so this is not trustless and is not sold as such.
    expect(html).toMatch(/HMAC/);
    expect(html).toMatch(/server-held secret/i);
    // A proof binds to an address without showing the asker controls it.
    expect(html).toMatch(/does not exist yet/i);
  });

  it("will not call a testnet credential a verified company", () => {
    const html = text(SLUG);
    for (const m of html.matchAll(/verified compan(?:y|ies)/gi)) {
      const before = html.slice(Math.max(0, (m.index ?? 0) - 30), m.index);
      expect(before, `"${m[0]}" at ${m.index} is not negated`).toMatch(/\b(not|never|rather than)\b/i);
    }
  });

  it("names the contract's own refusals rather than inventing copy", () => {
    const html = text(SLUG);
    for (const err of [
      "NotQualified",
      "NullifierAlreadyUsed",
      "QualificationExpired",
      "ConcordiumQualifierNotSet",
    ]) {
      expect(html).toContain(err);
    }
  });

  it("says the lapsed bidder loses the tender and keeps the deposit", () => {
    // The award is refused, not the reveal, which is the whole reason for the second check.
    expect(text(SLUG)).toMatch(/loses the tender and keeps the deposit/i);
  });

  it("is reachable from every page whose subject it changed", () => {
    // A guide nothing links to is a guide nobody reads. These four pages each describe a step the
    // gate now sits in front of.
    for (const from of ["how-it-works", "for-buyers", "for-suppliers", "verifying-a-decision"]) {
      expect(readDoc(from)?.html ?? "", `${from} does not link to the guide`).toContain(
        `/docs/${SLUG}`,
      );
    }
  });

  it("no longer tells a reader that identity here is only a wallet address", () => {
    /*
     * The sentence this replaced was true when it was written and false by the time the gate
     * shipped. Pinned as a claim rather than a phrase: what must not come back is the unqualified
     * version, so the check allows it only where the page says which tenders it applies to.
     */
    const html = text("verifying-a-decision");
    for (const m of html.matchAll(/wallet address and a signature/gi)) {
      const around = html.slice(Math.max(0, (m.index ?? 0) - 200), m.index);
      expect(around, "the wallet-address claim is stated unconditionally").toMatch(/ungated/i);
    }
  });
});
