import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STANDARD_RUBRIC,
  hashRubric,
  hashScoringRubric,
  rubricFromWeights,
} from "@sealedrfq/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = `file:${join(mkdtempSync(join(tmpdir(), "rubric-")), "test.db")}`;

/**
 * Which rubric a tender is scored against, and whether the evaluator can prove it is the right one.
 *
 * WHAT `verified` ACTUALLY DECIDES, because it is easy to read as a formality. The evaluator hashes
 * what it scored with and compares against the `rubricHash` in contract storage. If they differ it
 * recommends nobody — and `RFQRegistry.award` then reverts on the missing attestation, so the
 * tender has no exit but `closeNoAward`. That is not a warning; it is a tender that cannot be
 * awarded. The file this all hangs off says so from experience: a placeholder hash once made every
 * tender the application published unawardable.
 *
 * SO THESE TESTS ARE ABOUT ONE EQUALITY. A tender commits a hash before bidding opens; the
 * evaluator must find the document that produces it. Two schemas can produce one, and the wrong
 * function over the right document produces neither.
 */

const BUYER = "0x3a9a536533fb2e33E0a6F6254B88065F6351C88E";

// biome-ignore lint/suspicious/noExplicitAny: imported after env setup
let evaluator: any;

beforeAll(async () => {
  const { EvaluatorService } = await import("../src/modules/evaluator/evaluator.service.js");
  // Nothing here reaches a chain: `rubricFor` takes the metadata URI and the committed hash.
  evaluator = new EvaluatorService({ chainId: 5042002 } as never);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  const { clearMetadataCache } = await import("../src/modules/evaluator/metadata.js");
  clearMetadataCache?.();
});

/** A v2 rubric over the measurable criteria, weighted differently from the standard. */
const PER_TENDER = rubricFromWeights({ price: 7000, delivery: 2000, quality: 1000 });

/**
 * Serve a JSON document at one URL and 404 everything else, as a published tender would.
 *
 * A PUBLIC IP LITERAL RATHER THAN A HOSTNAME, because `assertPublicHost` does a real DNS lookup and
 * returns early only for a literal that is not private. A made-up hostname does not resolve, the
 * lookup throws, and every case here would pass or fail for that reason instead of the one it is
 * testing — the fetch stub would never even be reached.
 */
function serving(at: string, body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      if (String(url) === at) {
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }),
  );
}

describe("a tender with no rubric of its own", () => {
  /**
   * THE CASE THAT MUST NOT REGRESS. Every tender published before `requests` could carry a rubric
   * committed the standard weights, and that hash is immutable in contract storage. If this stopped
   * verifying, every existing tender would become unawardable — which is exactly the failure the
   * publish flow was once fixed for.
   */
  it("still verifies against the standard weights, with nothing published", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not found", { status: 404 })),
    );
    const committed = hashScoringRubric(STANDARD_RUBRIC);
    const out = await evaluator.rubricFor("https://93.184.216.34/tender/abc", committed);
    expect(out.verified).toBe(true);
    expect(out.scoring.kind).toBe("v1");
    expect(out.scoring.rubric).toEqual(STANDARD_RUBRIC);
  });

  it("verifies when the notice serves the standard weights explicitly", async () => {
    // A tender with no rubric still publishes one, because "this tender uses the standard weights"
    // is a fact a bidder is entitled to read rather than having to infer from silence.
    serving("https://93.184.216.34/tender/abc/rubric.json", {
      schema: "sealedrfq.rubric.v1",
      rubric: STANDARD_RUBRIC,
    });
    const out = await evaluator.rubricFor(
      "https://93.184.216.34/tender/abc",
      hashScoringRubric(STANDARD_RUBRIC),
    );
    expect(out.verified).toBe(true);
    expect(out.scoring.kind).toBe("v1");
  });
});

describe("a tender with its own rubric", () => {
  /**
   * THE WHOLE POINT. The buyer set criteria, the pack committed their hash, the chain holds it, and
   * the evaluator has to find the document and reproduce the value — with the v2 function, since
   * hashing a v2 document with the v1 one produces something that matches nothing.
   */
  it("finds the published criteria and verifies them against the committed hash", async () => {
    serving("https://93.184.216.34/tender/abc/rubric.json", {
      schema: "sealedrfq.rubric.v2",
      rubric: PER_TENDER,
    });
    const out = await evaluator.rubricFor(
      "https://93.184.216.34/tender/abc",
      hashRubric(PER_TENDER),
    );
    expect(out.verified).toBe(true);
    expect(out.scoring.kind).toBe("v2");
    expect(
      out.scoring.rubric.criteria.find((c: { id: string }) => c.id === "price").weightBps,
    ).toBe(7000);
  });

  it("refuses to call it verified when the published rubric is not the committed one", async () => {
    // A buyer who changed the criteria after publication, or a served document somebody swapped.
    // Either way the honest answer is that the criteria could not be confirmed — and no winner is
    // recommended, which is what stops an award against criteria nobody committed to.
    serving("https://93.184.216.34/tender/abc/rubric.json", {
      schema: "sealedrfq.rubric.v2",
      rubric: rubricFromWeights({ price: 1000, delivery: 1000, quality: 8000 }),
    });
    const out = await evaluator.rubricFor(
      "https://93.184.216.34/tender/abc",
      hashRubric(PER_TENDER),
    );
    expect(out.verified).toBe(false);
  });

  /**
   * THE TWO SCHEMAS ARE NOT TWO SPELLINGS OF ONE THING. Hashing a v2 document with
   * `hashScoringRubric` was the obvious way to write this and would have produced a value matching
   * nothing — which reads in production as "the criteria could not be confirmed" on a correctly
   * published tender, the hardest kind of bug to trace back to its cause.
   */
  it("hashes v2 with the v2 function, which v1 could not reproduce", async () => {
    expect(hashRubric(PER_TENDER)).not.toBe(
      hashScoringRubric({ price: 70, delivery: 20, quality: 10 }),
    );
  });

  it("does not mistake a v2 document for the standard weights when the fetch fails", async () => {
    // Unreachable is not "no rubric": falling back to the standard weights here would report
    // `verified: false` against a tender whose criteria were fine, which is correct, and must not
    // instead report `true` by scoring something else.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 500 })),
    );
    const out = await evaluator.rubricFor(
      "https://93.184.216.34/tender/abc",
      hashRubric(PER_TENDER),
    );
    expect(out.verified).toBe(false);
    expect(out.scoring.kind).toBe("v1");
  });
});

describe("what it will not accept as a rubric", () => {
  it("ignores a v2 document whose weights do not add up and falls through", async () => {
    // `parseRubric` refuses it — "a rubric that does not add up scores every bid against a
    // different denominator" — and a malformed document at one of several places this looks is not
    // an error to raise, it is a reason to keep looking.
    serving("https://93.184.216.34/tender/abc/rubric.json", {
      schema: "sealedrfq.rubric.v2",
      rubric: {
        schema: "sealedrfq.rubric.v2",
        version: 1,
        criteria: [{ id: "price", label: "Price", weightBps: 9999, direction: "lower_is_better" }],
      },
    });
    const out = await evaluator.rubricFor(
      "https://93.184.216.34/tender/abc",
      hashScoringRubric(STANDARD_RUBRIC),
    );
    // Fell through to the standard weights, which is what this tender committed to.
    expect(out.scoring.kind).toBe("v1");
    expect(out.verified).toBe(true);
  });

  it("ignores an HTML notice page, which is what every existing metadataURI serves", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<!doctype html><title>Tender</title>", { status: 200 })),
    );
    const out = await evaluator.rubricFor(
      "https://93.184.216.34/tender/abc",
      hashScoringRubric(STANDARD_RUBRIC),
    );
    expect(out.scoring.kind).toBe("v1");
    expect(out.verified).toBe(true);
  });

  it("asks for nothing when the tender published no address at all", async () => {
    // An invite-only tender has no public notice, so `metadataURI` is empty. There is nowhere to
    // look and the standard weights are the answer.
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const out = await evaluator.rubricFor("", hashScoringRubric(STANDARD_RUBRIC));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(out.verified).toBe(true);
  });
});
