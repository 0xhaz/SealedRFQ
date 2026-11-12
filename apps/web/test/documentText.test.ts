import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analysisSourcesFromDocuments,
  extractDocumentText,
} from "@/lib/v2/documentText";

/**
 * What a document has to survive before the copilot is allowed to cite it.
 *
 * The fixtures are deliberately real files rather than hand-written byte strings, because the
 * failures this module exists to catch are properties of real files: a PDF written by a printer
 * driver, the same driver's output for an image with no text in it, and a PNG with a `.pdf` name.
 * They are in `test/fixtures/`, which biome does not touch — a formatter rewrote a checked-in
 * fixture once and changed its hash.
 *
 * `scanned-no-text-layer.pdf` is a valid, parseable, one-page PDF whose only content is a bitmap.
 * It is the case that matters most: every length check passes, every structural check passes, and
 * the text is empty. Treated as a source it would reach the model under an alias and could then
 * accept any citation, which is the exact failure the citation gates were written to prevent.
 */
const fixture = (name: string) =>
  new Uint8Array(readFileSync(join(process.cwd(), "test/fixtures", name)));

const utf8 = (s: string) => new TextEncoder().encode(s);

const RESPONSE_TEXT =
  "Lead times of twelve weeks apply to all custom tooling. Payment terms are 45 days net.";

describe("formats that genuinely extract", () => {
  it("reads a PDF with a text layer, verbatim enough to quote", async () => {
    const got = await extractDocumentText(fixture("capability-statement.pdf"));
    expect(got.readable).toBe(true);
    if (!got.readable) return;
    expect(got.format).toBe("pdf");
    expect(got.text).toContain("Lead times of twelve weeks apply to all custom tooling");
    expect(got.text).toContain("IEC 61850 certification is held for the whole product line");
  });

  it("reads a plain UTF-8 text file, including the characters a quote match folds", async () => {
    const got = await extractDocumentText(utf8(`﻿We hold 4000 units — “in stock” — in Oslo.
Our standard payment terms are 30 days net.`));
    expect(got.readable).toBe(true);
    if (!got.readable) return;
    expect(got.format).toBe("text");
    // The BOM is dropped and nothing else is: the em dash and the curly quotes are left exactly as
    // written, because the citation match folds typesetting and this must not pre-fold it.
    expect(got.text.startsWith("We hold")).toBe(true);
    expect(got.text).toContain("— “in stock” —");
  });
});

describe("a document that could not be read is said to be unreadable", () => {
  it("refuses a PDF with no text layer rather than passing on nothing", async () => {
    const got = await extractDocumentText(fixture("scanned-no-text-layer.pdf"));
    expect(got.readable).toBe(false);
    if (got.readable) return;
    expect(got.reason).toMatch(/no text layer/);
    expect(got.reason).toMatch(/no OCR/);
  });

  it("reports what the bytes are, not what the name claims", async () => {
    // The file is called .pdf and is a PNG. Nothing in this module reads an extension, so the
    // mismatch is not a case to handle: it is the answer.
    const got = await extractDocumentText(fixture("photo-named-as.pdf"));
    expect(got.readable).toBe(false);
    if (got.readable) return;
    expect(got.reason).toMatch(/PNG image/);
  });

  it("names the formats it does not read, instead of parsing them badly", async () => {
    const cases: [Uint8Array, RegExp][] = [
      [new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]), /\.docx/],
      [new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), /pre-2007/],
      [utf8("{\\rtf1\\ansi hello"), /RTF/],
      [new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), /JPEG/],
      [new Uint8Array([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0]), /gzip/],
    ];
    for (const [bytes, reason] of cases) {
      const got = await extractDocumentText(bytes);
      expect(got.readable).toBe(false);
      if (!got.readable) expect(got.reason).toMatch(reason);
    }
  });

  it("refuses a damaged or truncated PDF without quoting the bytes back", async () => {
    const broken = new Uint8Array(fixture("capability-statement.pdf").subarray(0, 600));
    const got = await extractDocumentText(broken);
    expect(got.readable).toBe(false);
    if (got.readable) return;
    expect(got.reason).toMatch(/could not be parsed/);
    // The reason is rendered on a page and is the only thing a buyer is told. A parser message can
    // carry the content it choked on, so none of the content appears in it.
    expect(got.reason).not.toMatch(/Lead times|twelve weeks|%PDF/);
  });

  it("refuses text whose bytes are not valid UTF-8, rather than guessing an encoding", async () => {
    // A cp1252 curly apostrophe. Decoded loosely this is text-shaped noise the model could quote
    // and nobody could check; refused, it is a named file the buyer can see was left out.
    const got = await extractDocumentText(
      new Uint8Array([...utf8("Our terms are 30 days net"), 0x92, ...utf8("s standard.")]),
    );
    expect(got.readable).toBe(false);
    if (!got.readable) expect(got.reason).toMatch(/not valid UTF-8/);
  });

  it("refuses glyph soup from a PDF whose fonts carry no encoding", async () => {
    // What pdf.js hands back when there is no ToUnicode map: raw glyph indices, which land in the
    // private-use area. Long, text-shaped, and completely unverifiable.
    const soup = `${"".repeat(40)}Payment terms`;
    const got = await extractDocumentText(utf8(soup));
    expect(got.readable).toBe(false);
    if (!got.readable) expect(got.reason).toMatch(/not legible/);
  });

  it("refuses an empty file and one with too little to cite", async () => {
    expect(await extractDocumentText(new Uint8Array())).toMatchObject({ readable: false });
    // Shorter than a quote plus any context, so there is nothing a citation could point into.
    const got = await extractDocumentText(utf8("30 days net"));
    expect(got.readable).toBe(false);
  });

  it("leaves an over-long document out whole rather than reading part of it", async () => {
    const got = await extractDocumentText(utf8("Payment terms are 30 days net. ".repeat(20_000)));
    expect(got.readable).toBe(false);
    if (!got.readable) expect(got.reason).toMatch(/rather than read in part/);
  });

  it("says nothing about the content in any refusal", async () => {
    const secret = "our confidential unit price is 412 EUR";
    for (const bytes of [utf8(secret), utf8(`%PDF-1.4\n${secret}`), fixture("photo-named-as.pdf")]) {
      const got = await extractDocumentText(bytes);
      if (!got.readable) expect(got.reason).not.toContain("412");
    }
  });
});

describe("building the copilot's document sources", () => {
  const docs = [
    { id: "d-good", filename: "capability-statement.pdf", sha256: "a" },
    { id: "d-scan", filename: "scanned-no-text-layer.pdf", sha256: "b" },
    { id: "d-photo", filename: "photo-named-as.pdf", sha256: "c" },
    { id: "d-gone", filename: "tampered.pdf", sha256: "d" },
    { id: "d-unnamed", filename: "   ", sha256: "e" },
  ];

  const read = async (id: string) => {
    if (id === "d-gone") throw new Error("the stored file failed its integrity check");
    if (id === "d-unnamed") return { filename: "", bytes: utf8(RESPONSE_TEXT) };
    const doc = docs.find((d) => d.id === id);
    return { filename: doc?.filename ?? "", bytes: fixture(doc?.filename ?? "") };
  };

  it("keeps only the documents whose text was actually recovered", async () => {
    const { sources, unreadable } = await analysisSourcesFromDocuments(docs, read);
    expect(sources.map((s) => s.id)).toEqual(["d-good", "d-unnamed"]);
    expect(sources.every((s) => s.kind === "document")).toBe(true);
    expect(unreadable.map((u) => u.id)).toEqual(["d-scan", "d-photo", "d-gone"]);
  });

  it("names every document it left out, so none of them disappears quietly", async () => {
    const { unreadable } = await analysisSourcesFromDocuments(docs, read);
    expect(unreadable.map((u) => u.label)).toEqual([
      "scanned-no-text-layer.pdf",
      "photo-named-as.pdf",
      "tampered.pdf",
    ]);
    for (const u of unreadable) expect(u.reason.length).toBeGreaterThan(10);
  });

  it("does not forward what a failed read threw", async () => {
    const { unreadable } = await analysisSourcesFromDocuments(docs, read);
    const gone = unreadable.find((u) => u.id === "d-gone");
    expect(gone?.reason).toMatch(/could not be read back/);
    expect(gone?.reason).not.toMatch(/integrity check/);
  });

  it("gives a nameless attachment a label rather than an empty one", async () => {
    const { sources } = await analysisSourcesFromDocuments(docs, read);
    expect(sources.find((s) => s.id === "d-unnamed")?.label).toBe("an attachment with no name");
  });

  it("carries no filename or id into the text it hands on", async () => {
    // The agent aliases sources as S1, S2 and sends only `text`. That only holds if `text` is the
    // document and nothing else has been prepended to it.
    const { sources } = await analysisSourcesFromDocuments(docs, read);
    for (const s of sources) {
      expect(s.text).not.toContain(s.id);
      expect(s.text).not.toContain(".pdf");
    }
  });
});
