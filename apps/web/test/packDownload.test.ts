import { describe, expect, it } from "vitest";
import {
  DOCUMENT_RESPONSE_HEADERS,
  PACK_TOKEN_COOKIE,
  contentDisposition,
  mintAnonToken,
  reusableAnonToken,
  servableMediaType,
  tokenCookiePath,
} from "../lib/v2/packDownload";

/**
 * The public download route's header and token decisions, each tested where it lives.
 *
 * None of these is an entitlement test. Whether a pack may be served at all is decided by migration
 * 0026's policies and proved by `packages/db/test/publicPack.test.ts`, which deletes a policy term
 * and watches a forbidden read succeed. These are about the other half: once the policy has said
 * yes, what is safe to put in a response to a stranger about a file a buyer uploaded.
 */

/** The column's own pattern, restated here so a drift in `lib/v2` is visible from the test too. */
const COLUMN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/** Control characters, written as code points so no editor or formatter can lose them. */
const ch = (...codes: number[]) => String.fromCharCode(...codes);
const NUL = ch(0);
const DEL = ch(0x7f);

describe("the anonymous download token", () => {
  it("is opaque, random, and the shape the column admits", () => {
    const a = mintAnonToken();
    const b = mintAnonToken();
    expect(a).toMatch(COLUMN_PATTERN);
    expect(b).toMatch(COLUMN_PATTERN);
    // Two mints differ. A fixed or weakly-seeded token would merge two suppliers into one addressee
    // in the buyer's notification list, which is the list an addendum is sent against.
    expect(a).not.toBe(b);
    expect(new Set(Array.from({ length: 200 }, mintAnonToken)).size).toBe(200);
  });

  it("is long enough that guessing another visitor's is not a strategy", () => {
    // 24 random bytes, base64url: 32 characters, 192 bits. A floor rather than an exact length, so
    // a later and longer token is not a test failure.
    expect(mintAnonToken().length).toBeGreaterThanOrEqual(32);
  });

  it("reuses a well-formed cookie, so one visitor is one addressee", () => {
    const token = mintAnonToken();
    expect(reusableAnonToken(token)).toBe(token);
  });

  it("discards a cookie the column would refuse, rather than passing it on", () => {
    // Every one of these would otherwise reach `pack_downloads` as a `23514` *after* the entitlement
    // check and *before* the bytes: a refusal a stranger cannot explain and the buyer never sees.
    for (const bad of [
      "",
      "short",
      "x".repeat(15),
      "x".repeat(129),
      "has spaces in it ok",
      "has/slash/and+plus=",
      "10.0.0.1",
      `token${ch(13, 10)}Set-Cookie: a=b`,
      "'; DROP TABLE pack_downloads;--",
    ]) {
      expect([bad, reusableAnonToken(bad)]).toEqual([bad, null]);
    }
    expect(reusableAnonToken(undefined)).toBeNull();
    expect(reusableAnonToken(null)).toBeNull();
  });

  it("is named on a cookie this application owns", () => {
    expect(PACK_TOKEN_COOKIE).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe("the cookie path the token is kept under", () => {
  it("names one tender, so the token is an addressee and not an identity", () => {
    /*
     * What `pack_downloads` needs is "one visitor is one addressee **per tender**". A cookie at
     * `/tender` with a year's life would hand the same token to every buyer on the platform through
     * `downloadersFor`: a buyer running five tenders would see that one anonymous party took all
     * five packs, and two buyers comparing lists could follow a bidder between organisations.
     */
    const id = "7b11b0b0-0001-4000-8000-000000000001";
    expect(tokenCookiePath(id)).toBe(`/tender/${id}`);
    // Two tenders, two paths. The browser then sends each token only back to the tender it belongs
    // to, which is the whole property.
    expect(tokenCookiePath("7b11b0b0-0002-4000-8000-000000000002")).not.toBe(tokenCookiePath(id));
    expect(tokenCookiePath(id)).not.toBe("/tender");
  });

  it("refuses to build a path out of anything that is not a uuid", () => {
    /*
     * A `Path` attribute assembled from a url segment is a cookie-attribute injection surface, and
     * null rather than a fallback to `/tender` because a fallback would quietly restore the
     * cross-tender cookie. Unreachable from the route — the entitlement read has already accepted
     * the id as a uuid — but "the caller already checked" is not a property of this function.
     */
    for (const bad of [
      "",
      "not-a-uuid",
      "..",
      "7b11b0b0-0001-4000-8000-000000000001/../..",
      "7b11b0b0-0001-4000-8000-000000000001; Domain=evil.test",
      `7b11b0b0-0001-4000-8000-000000000001${ch(13, 10)}Set-Cookie: a=b`,
      "7b11b0b0-0001-4000-8000-00000000000",
      "7b11b0b0-0001-4000-8000-0000000000011",
    ]) {
      expect([bad, tokenCookiePath(bad)]).toEqual([bad, null]);
    }
  });
});

describe("the media type a pack document is served as", () => {
  it("passes through the types `addPackDocument` records", () => {
    // The twelve the extension allow-list can produce. Not one of them is `text/html` or
    // `image/svg+xml`, which is why it is worth naming them all.
    for (const t of [
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.ms-excel",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "text/csv",
      "text/plain",
      "application/zip",
      "image/png",
      "image/jpeg",
      "image/vnd.dwg",
      "application/octet-stream",
    ]) {
      expect([t, servableMediaType(t)]).toEqual([t, t]);
    }
  });

  it("refuses anything the column would store but a header should not carry", () => {
    // `pack_documents.media_type`'s only CHECK is `length BETWEEN 1 AND 128`, so each of these is a
    // value a later writer could put there and this route would otherwise hand to a browser.
    for (const bad of [
      "",
      "text/html; charset=utf-8",
      'text/html; x="y"',
      `text/html${ch(13, 10)}X-Injected: 1`,
      "not a media type",
      "/",
      "text/",
      "/html",
      "a".repeat(200),
    ]) {
      expect([bad, servableMediaType(bad)]).toEqual([bad, "application/octet-stream"]);
    }
  });
});

describe("the Content-Disposition a pack document carries", () => {
  it("is always an attachment, for every type, published or not", () => {
    expect(contentDisposition("spec.pdf").startsWith("attachment;")).toBe(true);
    expect(contentDisposition("notes.html").startsWith("attachment;")).toBe(true);
    expect(contentDisposition("drawing.svg")).not.toContain("inline");
  });

  it("carries the name twice: an ASCII rewrite and the real one, encoded", () => {
    expect(contentDisposition("spec.pdf")).toBe(
      "attachment; filename=\"spec.pdf\"; filename*=UTF-8''spec.pdf",
    );
    const nonAscii = contentDisposition("spécification — v2.pdf");
    expect(nonAscii).toContain('filename="sp_cification _ v2.pdf"');
    expect(nonAscii).toContain("filename*=UTF-8''sp%C3%A9cification%20%E2%80%94%20v2.pdf");
  });

  it("cannot be escaped by a crafted filename", () => {
    /*
     * `pack_documents_filename_plain` refuses a path separator and the two dot names and nothing
     * else, so every one of these is a name a buyer can really publish. Three properties matter: the
     * header carries no CR or LF — Node refuses to send a header value containing one, so the
     * alternative is a 500 on a file a buyer really published; the quoted-string holds exactly one
     * pair of quotes, so nothing after it can be read as another parameter; and the fallback is
     * printable ASCII, so no client has to guess at a byte.
     */
    for (const crafted of [
      'invoice.pdf"; filename="evil.html',
      'x"; x="y',
      `a${ch(13, 10)}X-Injected: 1`,
      `a${ch(10)}b`,
      `a${ch(13)}`,
      `a${NUL}b`,
      "semi;colon.pdf",
      "back\\slash.pdf",
      `${DEL}.pdf`,
    ]) {
      const header = contentDisposition(crafted);
      expect([crafted, /[\r\n]/.test(header)]).toEqual([crafted, false]);
      expect(header.match(/"/g)).toHaveLength(2);
      expect(header).toMatch(/^attachment; filename="[^"\\\r\n]*"; filename\*=UTF-8''\S*$/);
      /*
       * Printable ASCII in the fallback, checked by code point rather than by a character class: a
       * class spelling this range with `\u00xx` escapes was rewritten by the formatter into one that
       * parsed as something else and still passed, which is the kind of test that is worse than none.
       */
      const fallback = header.slice(
        'attachment; filename="'.length,
        header.indexOf('"; filename*'),
      );
      const outside = [...fallback].filter((c) => c < " " || c > "~");
      expect([crafted, outside]).toEqual([crafted, []]);
      // And the percent-encoded form never carries a raw delimiter either.
      const encoded = header.slice(header.indexOf("filename*=UTF-8''"));
      expect([crafted, /[\r\n";\\]/.test(encoded)]).toEqual([crafted, false]);
    }
  });

  it("never sends an empty filename, which some clients save as nameless", () => {
    // Only a name that is already empty of printable characters falls back, and the one such name
    // the column admits is made of spaces — which `packDocumentFromForm` refuses, so it can only
    // arrive from a statement written somewhere other than this application.
    expect(contentDisposition("   ")).toContain('filename="download"');
    // A name of control characters is *not* empty: each becomes `_`, which is a name a person can
    // see and ask about. Asserted so the substitution is a decision rather than an accident.
    expect(contentDisposition(ch(1, 2))).toContain('filename="__"');
    expect(contentDisposition("  ")).toContain('filename="__"');
  });

  it("leaves no RFC 8187 non-attr-char raw in the encoded form", () => {
    // `encodeURIComponent` leaves `!'()*~` alone and four of those are not attr-char.
    expect(contentDisposition("a'b(c)d*e.pdf")).toContain("filename*=UTF-8''a%27b%28c%29d%2Ae.pdf");
  });
});

describe("the headers every served document carries", () => {
  it("stops a browser deciding for itself what the bytes are", () => {
    expect(DOCUMENT_RESPONSE_HEADERS["x-content-type-options"]).toBe("nosniff");
    expect(DOCUMENT_RESPONSE_HEADERS["content-security-policy"]).toContain("default-src 'none'");
    expect(DOCUMENT_RESPONSE_HEADERS["content-security-policy"]).toContain("sandbox");
  });

  it("keeps the response out of shared caches", () => {
    // A cached response is a download that does not run the route, and a download that does not run
    // the route is one the buyer never records and an addendum never reaches.
    expect(DOCUMENT_RESPONSE_HEADERS["cache-control"]).toContain("no-store");
  });

  it("asks a crawler not to index or follow a url whose fetch writes a row", () => {
    /*
     * A fetch of a download url writes into `pack_downloads`, which has no UPDATE and no DELETE path
     * through the application role — so a crawler leaves a permanent phantom anonymous supplier in
     * the buyer's addendum notification scope, a fresh one each pass because crawlers keep no
     * cookies. This header is read after the fetch, so it stops the *next* crawler and the search
     * result that would have sent more; the page's own `nofollow` and `app/robots.ts` are what stop
     * the first.
     */
    expect(DOCUMENT_RESPONSE_HEADERS["x-robots-tag"]).toBe("noindex, nofollow");
  });
});
