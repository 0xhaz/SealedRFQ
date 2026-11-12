/**
 * Turning an uploaded attachment into text the copilot may read, or saying plainly that it cannot.
 *
 * This is the half of "citations back to source documents" that decides what a document *is*. The
 * bytes are already decrypted by the time they arrive here, and the only question left is whether
 * what came out of them is words somebody wrote. Three failures have to be told apart from success,
 * because all three look like success if you do not look:
 *
 * - a scan, or any PDF with no text layer, which extracts to nothing;
 * - a file that is not what its name claims, which is why nothing here reads the extension;
 * - a PDF whose fonts carry no usable encoding, which extracts to glyph soup.
 *
 * All three are reported as "this document could not be read" and the document is then **not a
 * source**. That matters more than it sounds: a source with empty or garbled text still gets an
 * alias, still goes to the model, and still accepts a citation — and a citation pointing at a
 * document whose text was never recovered is exactly the fabrication the copilot's citation gates
 * were written to stop. The cheapest way to keep that promise is to refuse to call such a file a
 * source at all, so this module decides and the page shows what it decided.
 *
 * Nothing here logs, caches or writes anything. The extracted text is an attachment's full
 * contents: more likely than a response row to carry a third party's or a person's data, and not
 * this module's to put anywhere but in the return value.
 */
import type { AnalysisSource } from "@/lib/v2/copilot";
import type { RequestDocument } from "@sealedrfq/db/documents";

/** The formats that genuinely work. Anything not on this list is reported, never guessed at. */
export type ReadableFormat = "pdf" | "text";

export type Extraction =
  | { readable: true; format: ReadableFormat; text: string }
  /** Why a buyer is not seeing this document in the corpus. Safe to render: it quotes no content. */
  | { readable: false; reason: string };

/**
 * A file this big is a mistake or an attack, and either way refusing costs less than parsing.
 *
 * pdf.js on a hostile PDF is unbounded work on a request thread, and this is the only bound that
 * does not require guessing how long is too long.
 */
const MAX_BYTES = 20 * 1024 * 1024;

/** Enough for a tender pack. Past it the time to extract stops being worth the wait. */
const MAX_PAGES = 200;

/**
 * The agent's own limit for one source (`MAX_SOURCE_CHARS` in `copilot.controller.ts`).
 *
 * Checked here so an over-long document is one named file the buyer is told about, rather than a
 * 400 that kills the whole run. It is not truncated: half a document presented as a document is
 * the same lie the service refuses a truncated corpus for.
 */
const MAX_CHARS = 400_000;

/**
 * Below this there is nothing a citation could point at.
 *
 * `MIN_QUOTE_LENGTH` in `copilot.ts` is 16 normalised characters, so a document that cannot supply
 * one quote with any context around it is not a source — it is an empty row that would nonetheless
 * be offered to the model under an alias.
 */
const MIN_CHARS = 40;

/**
 * Control characters, the replacement character, and the private-use area.
 *
 * The last is the tell for a PDF whose fonts have no `ToUnicode` map: pdf.js hands back the glyph
 * indices it was given, which land in U+E000–U+F8FF and look like text to every check that only
 * counts length.
 */
const ILLEGIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-�]/gu;

/**
 * One stray glyph in a long document is a typesetting accident; one in twenty is a broken encoding.
 *
 * Erring towards refusal here is the safe direction: a document wrongly refused is a named file the
 * buyer can see was left out, and a document wrongly accepted is noise the model may cite.
 */
const MAX_ILLEGIBLE_SHARE = 0.05;

const SIGNATURES: { bytes: number[]; at?: number; what: string }[] = [
  { bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], what: "a PNG image" },
  { bytes: [0xff, 0xd8, 0xff], what: "a JPEG image" },
  { bytes: [0x47, 0x49, 0x46, 0x38], what: "a GIF image" },
  { bytes: [0x49, 0x49, 0x2a, 0x00], what: "a TIFF image" },
  { bytes: [0x4d, 0x4d, 0x00, 0x2a], what: "a TIFF image" },
  { bytes: [0x66, 0x74, 0x79, 0x70], at: 4, what: "an image or a video" },
  {
    bytes: [0x50, 0x4b, 0x03, 0x04],
    what: "a zip container, which is what a .docx, .xlsx or .odt file is",
  },
  {
    bytes: [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1],
    what: "a pre-2007 Microsoft Office file",
  },
  { bytes: [0x7b, 0x5c, 0x72, 0x74, 0x66], what: "an RTF file" },
  { bytes: [0x1f, 0x8b], what: "a gzip archive" },
  { bytes: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], what: "a 7-Zip archive" },
  { bytes: [0x52, 0x61, 0x72, 0x21], what: "a RAR archive" },
];

/**
 * Decide what the bytes are, never what the name says they are.
 *
 * "A file that is not what its extension claims" stops being a case to handle and becomes the
 * default: a PNG called `quote.pdf` is reported as a PNG, because that is what was read.
 */
function sniff(bytes: Uint8Array): { kind: "pdf" } | { kind: "text" } | { kind: "opaque" } & { what: string } {
  // The spec allows junk before the header, and pdf.js looks this far for it, so this does too.
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  if (head.includes("%PDF-")) return { kind: "pdf" };

  for (const sig of SIGNATURES) {
    const at = sig.at ?? 0;
    if (sig.bytes.every((b, i) => bytes[at + i] === b)) return { kind: "opaque", what: sig.what };
  }

  // A NUL byte is the one reliable sign of something that is not text at all, and it is what keeps
  // an unrecognised binary out of the UTF-8 decoder's lap.
  if (bytes.subarray(0, 8192).includes(0)) {
    return { kind: "opaque", what: "a binary file of a kind nothing here recognises" };
  }
  return { kind: "text" };
}

/** The same sentence for every format that is simply not read, so the page reads consistently. */
const notRead = (what: string): Extraction => ({
  readable: false,
  reason: `its bytes are ${what}. This reads PDFs with a text layer and plain text files, and it does not run OCR, so there was nothing in it to read.`,
});

/**
 * Extract the text of one attachment, or say why there is none.
 *
 * Never throws: an attachment that cannot be read is an outcome to show a buyer, not an error that
 * takes the page down with it. Nothing a parser threw is forwarded either — a pdf.js error can
 * quote the bytes it choked on, and those bytes are somebody's confidential document.
 */
export async function extractDocumentText(bytes: Uint8Array): Promise<Extraction> {
  if (bytes.length === 0) return { readable: false, reason: "it is empty." };
  if (bytes.length > MAX_BYTES) {
    return {
      readable: false,
      reason: `it is ${Math.round(bytes.length / 1024 / 1024)}MB, over the ${MAX_BYTES / 1024 / 1024}MB this will open.`,
    };
  }

  const sniffed = sniff(bytes);
  if (sniffed.kind === "opaque") return notRead(sniffed.what);

  if (sniffed.kind === "text") {
    let text: string;
    try {
      // Strict: a mojibake decoding of a cp1252 file would be text-shaped noise the model could
      // quote, and a refusal the buyer can see is better than a paragraph nobody can check.
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    } catch {
      return notRead("not valid UTF-8 text, whatever else they are");
    }
    return judge(text, "text");
  }

  let text: string;
  try {
    // Loaded here rather than at the top of the module: it is a megabyte of pdf.js, and a page
    // with no PDF attached should not pay for it.
    const { extractText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(bytes, {
      // pdf.js writes its warnings to the console, and a warning can name what it was reading.
      // Nothing about an attachment is this app's to log.
      verbosity: 0,
      // An uploaded PDF is a file from a party the buyer invited but does not control, so it is
      // parsed without reaching outside itself: no system font lookup, no font registration in a
      // document that does not exist here. (`isEvalSupported` is deliberately absent rather than
      // false — the pdf.js in this build no longer has it, because it no longer compiles font
      // programs through `Function`.)
      useSystemFonts: false,
      disableFontFace: true,
    });
    if (pdf.numPages > MAX_PAGES) {
      return {
        readable: false,
        reason: `it has ${pdf.numPages} pages, over the ${MAX_PAGES} this will read.`,
      };
    }
    ({ text } = await extractText(pdf, { mergePages: true }));
  } catch {
    return {
      readable: false,
      reason:
        "it starts like a PDF but could not be parsed as one. A truncated, encrypted or damaged file reads this way.",
    };
  }
  return judge(text, "pdf");
}

/**
 * Decide whether what came out is worth citing, with the same answer for both formats.
 *
 * The thresholds are about honesty rather than quality: a document that is kept here is one a
 * citation can point into and a reader can check, and a document that is refused is one the page
 * will name and the model will never see.
 */
function judge(raw: string, format: ReadableFormat): Extraction {
  const text = raw.replace(/^﻿/, "").trim();
  if (text.length < MIN_CHARS) {
    return {
      readable: false,
      reason:
        format === "pdf"
          ? "it has no text layer, so nothing could be read from it. A scan or a photograph saved as a PDF reads this way, and there is no OCR here."
          : "it holds no readable text.",
    };
  }
  if (text.length > MAX_CHARS) {
    return {
      readable: false,
      reason: `it comes to ${Math.round(text.length / 1000)}k characters, over the ${Math.round(MAX_CHARS / 1000)}k the copilot reads from one source. It is left out whole rather than read in part.`,
    };
  }
  const illegible = (text.match(ILLEGIBLE) ?? []).length;
  if (illegible / text.length > MAX_ILLEGIBLE_SHARE) {
    return {
      readable: false,
      reason:
        "the characters recovered from it are not legible text, which usually means its fonts carry no encoding a reader can follow. Nothing is passed on, because a quote out of this would be unverifiable by anybody.",
    };
  }
  return { readable: true, format, text };
}

/** A document the buyer should be told about by name, and the reason it is not in the corpus. */
export type UnreadableDocument = { id: string; label: string; reason: string };

/**
 * Turn a request's attachments into copilot sources, keeping the ones that could not be read.
 *
 * The reader is injected rather than imported so this runs offline in `test/documentText.test.ts`,
 * the same arrangement `analyseRfi` uses for the model. The caller supplies
 * `(id) => getDocument(userId, orgId, id)`, which means every byte read here passed row-level
 * security on the way out of Postgres, one document at a time.
 */
export async function analysisSourcesFromDocuments(
  documents: RequestDocument[],
  read: (id: string) => Promise<{ filename: string; bytes: Uint8Array }>,
): Promise<{ sources: AnalysisSource[]; unreadable: UnreadableDocument[] }> {
  const sources: AnalysisSource[] = [];
  const unreadable: UnreadableDocument[] = [];

  for (const doc of documents) {
    const label = doc.filename.trim() || "an attachment with no name";
    let bytes: Uint8Array;
    try {
      ({ bytes } = await read(doc.id));
    } catch {
      // The thrown reason is not forwarded. `DocumentError`'s own sentences are harmless, but a
      // file-system error is not, and this path cannot tell them apart.
      unreadable.push({
        id: doc.id,
        label,
        reason: "its stored bytes could not be read back, so nothing came out of it.",
      });
      continue;
    }
    const extracted = await extractDocumentText(bytes);
    if (extracted.readable) {
      sources.push({ id: doc.id, kind: "document", label, text: extracted.text });
    } else {
      unreadable.push({ id: doc.id, label, reason: extracted.reason });
    }
  }
  return { sources, unreadable };
}
