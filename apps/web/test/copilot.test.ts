import {
  type AnalysisSource,
  CopilotDisplayError,
  assertNothingRanked,
  describeRejection,
  normaliseQuote,
  requestAnalysis,
  sourcesFromResponses,
  verifyAnalysis,
} from "@/lib/v2/copilot";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The corpus this request can read, standing in for RFI responses out of Postgres.
 *
 * Every quote asserted below is copied out of these strings. A test that wants a citation to verify
 * has to quote exactly, which is the discipline the gate imposes on the model.
 */
const SOURCES: AnalysisSource[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    kind: "response",
    label: "Nordkap Components AS",
    text: "We hold 4000 units in stock in Oslo and can ship within five working days. Payment terms are 30 days net.",
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    kind: "response",
    label: "Selat Supply Sdn Bhd",
    text: "Lead times of twelve weeks apply to all custom tooling. We do not accept retention.",
  },
];

const citation = (sourceId: string, quote: string) => ({ sourceId, quote });

const analysis = (over: Record<string, unknown> = {}) => ({
  model: "a-model",
  generatedAt: 1_700_000_000,
  findings: [
    {
      topic: "Lead times",
      statement: "Lead times run from days for stock to twelve weeks for tooling.",
      citations: [
        citation(SOURCES[0].id, "can ship within five working days"),
        citation(SOURCES[1].id, "Lead times of twelve weeks apply to all custom tooling"),
      ],
    },
  ],
  draft: {
    title: "Supply of components",
    scope: {
      statement: "Supply of components with defined lead times.",
      citations: [citation(SOURCES[0].id, "Payment terms are 30 days net")],
    },
    requirements: [
      {
        statement: "Payment terms of 30 days net or better.",
        citations: [citation(SOURCES[0].id, "Payment terms are 30 days net")],
      },
    ],
    proposedCriteria: [
      { id: "unit_price", label: "Unit price", weightBps: 6000, direction: "lower_is_better" },
      { id: "lead_time", label: "Lead time", weightBps: 4000, direction: "lower_is_better" },
    ],
    criteriaNote: "A proposal only.",
    openQuestions: ["Is certification mandatory?"],
  },
  rejected: [],
  removed: [],
  ...over,
});

describe("the display-time citation gate", () => {
  it("shows a citation that is in the source, named by the organisation that wrote it", () => {
    const verified = verifyAnalysis(analysis(), SOURCES);
    expect(verified.findings).toHaveLength(1);
    expect(verified.findings[0].citations[0]).toEqual({
      sourceId: SOURCES[0].id,
      kind: "response",
      label: "Nordkap Components AS",
      quote: "can ship within five working days",
    });
  });

  it("removes a finding whose citation names a source this request does not have", () => {
    const verified = verifyAnalysis(
      analysis({
        findings: [
          {
            topic: "Tooling",
            statement: "Tooling is charged at a flat rate across the market.",
            citations: [citation("a-document-from-another-tender", "tooling is charged at a flat rate")],
          },
        ],
      }),
      SOURCES,
    );
    expect(verified.findings).toHaveLength(0);
    expect(verified.rejected).toEqual([
      {
        reason: "unknown-source",
        claimedSourceId: "a-document-from-another-tender",
        quoteLength: 33,
      },
    ]);
    expect(verified.removed[0].why).toMatch(/checked again here/);
  });

  it("removes a finding whose quote the model composed, and does not repeat the quote", () => {
    const invented = "every respondent offers a twenty year unconditional warranty";
    const verified = verifyAnalysis(
      analysis({
        findings: [
          {
            topic: "Warranty",
            statement: "Twenty year warranties are standard in this market.",
            citations: [citation(SOURCES[0].id, invented)],
          },
        ],
      }),
      SOURCES,
    );
    expect(verified.findings).toHaveLength(0);
    expect(verified.rejected[0].reason).toBe("quote-not-found");
    // The invented words do not survive into anything a page could render, while the topic does:
    // the buyer is told a finding about warranties was taken away, without being shown the claim.
    expect(JSON.stringify(verified)).not.toContain("twenty year unconditional");
    expect(verified.removed[0].what).toBe("Warranty");
  });

  it("does not rescue a citation by finding the words in a different source", () => {
    // The quote is real, but it belongs to the other respondent. Searching the corpus would make an
    // attribution error disappear, and attribution is the whole content of a citation.
    const verified = verifyAnalysis(
      analysis({
        findings: [
          {
            topic: "Stock",
            statement: "Stock is held regionally.",
            citations: [citation(SOURCES[1].id, "We hold 4000 units in stock in Oslo")],
          },
        ],
      }),
      SOURCES,
    );
    expect(verified.findings).toHaveLength(0);
    expect(verified.rejected[0].reason).toBe("quote-not-found");
  });

  it("keeps a finding that has one good citation and shows what did not check out", () => {
    const verified = verifyAnalysis(
      analysis({
        findings: [
          {
            topic: "Lead times",
            statement: "Lead times vary widely.",
            citations: [
              citation(SOURCES[0].id, "can ship within five working days"),
              citation(SOURCES[1].id, "we guarantee next day delivery nationwide"),
            ],
          },
        ],
      }),
      SOURCES,
    );
    expect(verified.findings[0].citations).toHaveLength(1);
    expect(verified.findings[0].rejected).toHaveLength(1);
    expect(describeRejection(verified.findings[0].rejected[0])).toMatch(/do not appear/);
  });

  it("rejects a quote too short to be evidence", () => {
    const verified = verifyAnalysis(
      analysis({
        findings: [
          {
            topic: "Stock",
            statement: "Stock is held.",
            citations: [citation(SOURCES[0].id, "in stock")],
          },
        ],
      }),
      SOURCES,
    );
    expect(verified.rejected[0].reason).toBe("quote-too-short");
    expect(verified.findings).toHaveLength(0);
  });

  it("drops a draft requirement with nothing behind it", () => {
    const verified = verifyAnalysis(
      analysis({
        draft: {
          ...analysis().draft,
          requirements: [
            {
              statement: "Supplier shall hold ISO 9001.",
              citations: [citation(SOURCES[0].id, "we hold ISO 9001 for all of our sites")],
            },
          ],
        },
      }),
      SOURCES,
    );
    expect(verified.draft.requirements).toHaveLength(0);
    expect(verified.removed.some((r) => /not safe to put in front of a buyer/.test(r.why))).toBe(
      true,
    );
  });

  it("tolerates retypesetting but not paraphrase", () => {
    expect(normaliseQuote("CAN  SHIP\nwithin‐five")).toBe("can ship within-five");
    const verified = verifyAnalysis(
      analysis({
        findings: [
          {
            topic: "Lead times",
            statement: "Stock ships quickly.",
            citations: [citation(SOURCES[0].id, "CAN SHIP   within five\nworking days")],
          },
        ],
      }),
      SOURCES,
    );
    expect(verified.findings).toHaveLength(1);
  });
});

describe("the display-time no-scoring gate", () => {
  it("refuses an analysis that scores anything, rather than hiding the field", () => {
    expect(() => assertNothingRanked({ findings: [{ score: 91 }] })).toThrow(CopilotDisplayError);
    expect(() => verifyAnalysis(analysis({ ranking: [SOURCES[0].id] }), SOURCES)).toThrow(
      /would score or rank/,
    );
  });

  it("sees a renamed or nested one", () => {
    expect(() => assertNothingRanked({ a: [{ Total_BPS: 1 }] })).toThrow(CopilotDisplayError);
    expect(() => assertNothingRanked({ draft: { preferred: "x" } })).toThrow(CopilotDisplayError);
  });
});

describe("criteria stay a proposal", () => {
  it("shows criteria that fit the published rubric format", () => {
    expect(verifyAnalysis(analysis(), SOURCES).draft.proposedCriteria).toHaveLength(2);
  });

  it("shows none when the weights would not add up", () => {
    const over = {
      draft: {
        ...analysis().draft,
        proposedCriteria: [
          { id: "price", label: "Price", weightBps: 7000, direction: "lower_is_better" },
        ],
      },
    };
    expect(verifyAnalysis(analysis(over), SOURCES).draft.proposedCriteria).toBeNull();
  });

  it("shows none when a criterion id is repeated", () => {
    const over = {
      draft: {
        ...analysis().draft,
        proposedCriteria: [
          { id: "price", label: "Price", weightBps: 5000, direction: "lower_is_better" },
          { id: "price", label: "Price again", weightBps: 5000, direction: "lower_is_better" },
        ],
      },
    };
    expect(verifyAnalysis(analysis(over), SOURCES).draft.proposedCriteria).toBeNull();
  });
});

describe("asking the agent", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    process.env.AGENT_API_TOKEN = "";
  });

  it("refuses rather than showing an empty analysis when the token is not set", async () => {
    process.env.AGENT_API_TOKEN = "";
    const result = await requestAnalysis({ rfiId: "r", title: "t", sources: SOURCES });
    expect(result).toEqual({
      status: "unavailable",
      reason:
        "AGENT_API_TOKEN is not set on this deployment, so this app cannot ask the agent for an analysis.",
    });
  });

  it("says there is nothing to analyse rather than asking", async () => {
    process.env.AGENT_API_TOKEN = "t0ken";
    const result = await requestAnalysis({ rfiId: "r", title: "t", sources: [] });
    expect(result).toMatchObject({ status: "unavailable" });
    expect(result).not.toHaveProperty("analysis");
  });

  it("re-checks the agent's own answer, so a fabricated citation dies on this side too", async () => {
    process.env.AGENT_API_TOKEN = "t0ken";
    // An agent that has resolved nothing: this is what the second gate is for.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          analysis: analysis({
            findings: [
              {
                topic: "Warranty",
                statement: "Twenty year warranties are standard.",
                citations: [citation(SOURCES[0].id, "a twenty year unconditional warranty")],
              },
            ],
          }),
        }),
      })),
    );
    const result = await requestAnalysis({ rfiId: "r", title: "t", sources: SOURCES });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("unreachable");
    expect(result.analysis.findings).toHaveLength(0);
    expect(result.analysis.rejected[0].reason).toBe("quote-not-found");
  });

  it("refuses the whole answer when the agent returns something that ranks", async () => {
    process.env.AGENT_API_TOKEN = "t0ken";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ analysis: analysis({ scores: [{ s: 1 }] }) }),
      })),
    );
    const result = await requestAnalysis({ rfiId: "r", title: "t", sources: SOURCES });
    expect(result).toMatchObject({ status: "unavailable" });
    expect((result as { reason: string }).reason).toMatch(/score or rank/);
  });

  it("reports an unreachable agent as a sentence, not an exception", async () => {
    process.env.AGENT_API_TOKEN = "t0ken";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED 127.0.0.1:4020");
      }),
    );
    const result = await requestAnalysis({ rfiId: "r", title: "t", sources: SOURCES });
    expect(result).toEqual({ status: "unavailable", reason: "The agent could not be reached." });
  });
});

describe("the corpus", () => {
  it("is built from responses, skipping the ones with nothing in them", () => {
    const sources = sourcesFromResponses([
      { id: "a", org_name: "A", body: "something to read" },
      { id: "b", org_name: "B", body: "   " },
    ]);
    expect(sources).toEqual([
      { id: "a", kind: "response", label: "A", text: "something to read" },
    ]);
  });
});
