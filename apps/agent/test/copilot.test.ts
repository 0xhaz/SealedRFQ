import { beforeEach, describe, expect, it, vi } from "vitest";
import { approveDraftCriteria, parseAnalysis } from "../src/modules/copilot/copilot.analysis.js";
import {
  CopilotRefusal,
  assertNoRanking,
  normaliseKey,
} from "../src/modules/copilot/copilot.boundary.js";
import {
  type CopilotSource,
  aliasSources,
  resolveCitation,
} from "../src/modules/copilot/copilot.citations.js";
import type { CopilotModel } from "../src/modules/copilot/copilot.model.js";
import { analyseRfi } from "../src/modules/copilot/copilot.service.js";

/**
 * Two RFI responses, standing in for the confidential text the real thing reads.
 *
 * The quoted spans below are copied out of these strings on purpose: a test that asserts a citation
 * resolves has to quote the source exactly, which is the same discipline the model is held to.
 */
const SOURCES: CopilotSource[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    kind: "response",
    label: "Nordkap Components AS",
    text: "We hold 4000 units in stock in Oslo and can ship within five working days. Our standard payment terms are 30 days net. We cannot certify to IEC 61850 without a six week lead time.",
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    kind: "document",
    label: "capability-statement.pdf",
    text: "Lead times of twelve weeks apply to all custom tooling. Payment terms are 45 days net and we do not accept retention. IEC 61850 certification is held for the whole product line.",
  },
];

const ALIASED = aliasSources(SOURCES);

const finding = (over: Record<string, unknown> = {}) => ({
  topic: "Lead times",
  statement: "Lead times across the market range from days for stock to twelve weeks for tooling.",
  citations: [
    { sourceId: "S1", quote: "can ship within five working days" },
    { sourceId: "S2", quote: "Lead times of twelve weeks apply to all custom tooling" },
  ],
  ...over,
});

const draft = (over: Record<string, unknown> = {}) => ({
  title: "Supply of components",
  scope: {
    statement: "Supply of components with defined lead times and payment terms.",
    citations: [{ sourceId: "S1", quote: "Our standard payment terms are 30 days net" }],
  },
  requirements: [
    {
      statement: "Payment terms of 30 days net or better.",
      citations: [{ sourceId: "S1", quote: "Our standard payment terms are 30 days net" }],
    },
  ],
  proposedCriteria: [
    { id: "unit_price", label: "Unit price", weightBps: 6000, direction: "lower_is_better" },
    { id: "lead_time", label: "Lead time", weightBps: 4000, direction: "lower_is_better" },
  ],
  openQuestions: ["Is IEC 61850 certification mandatory?"],
  ...over,
});

const output = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ marketFindings: [finding()], draft: draft(), ...over });

const parse = (raw: string) =>
  parseAnalysis(raw, { rfiId: "rfi-1", model: "test-model", aliased: ALIASED, now: 1_700_000_000 });

/** A model that answers with whatever the test hands it, and records what it was asked. */
function stubModel(
  reply: string,
): CopilotModel & { seen: { system: string; user: string } | null } {
  return {
    id: "test-model",
    seen: null,
    async complete(input) {
      // biome-ignore lint/suspicious/noExplicitAny: the stub records its own input for assertions
      (this as any).seen = input;
      return { text: reply, model: "test-model-served" };
    },
  };
}

describe("the no-scoring boundary", () => {
  it("refuses a model output that scores anything", () => {
    expect(() => assertNoRanking({ marketFindings: [{ score: 92 }] })).toThrow(CopilotRefusal);
  });

  it("sees through a renamed key", () => {
    expect(normaliseKey("total_bps")).toBe("totalbps");
    expect(normaliseKey("TotalBPS")).toBe("totalbps");
    expect(() => assertNoRanking({ draft: { Total_BPS: 1 } })).toThrow(/would score, rank/);
  });

  it("finds a ranking nested inside an array", () => {
    expect(() => assertNoRanking({ a: [{ b: [{ ranking: ["S1", "S2"] }] }] })).toThrow(/\.ranking/);
  });

  it("refuses a per-supplier field, because a finding needs none", () => {
    expect(() => assertNoRanking({ draft: { suppliers: [] } })).toThrow(CopilotRefusal);
  });

  it("refuses the whole analysis rather than stripping the score out of it", () => {
    // The point of the refusal: a filtered analysis reads exactly like a clean one, and the buyer
    // would have no way to know the model had answered a question it was told not to answer.
    const raw = JSON.stringify({ marketFindings: [finding({ score: 7 })], draft: draft() });
    expect(() => parse(raw)).toThrow(/would score, rank or single out/);
  });

  it("drops a finding that talks about one respondent instead of the market", () => {
    const raw = JSON.stringify({
      marketFindings: [finding({ statement: "S1 can ship within five working days." })],
      draft: draft(),
    });
    const analysis = parse(raw);
    expect(analysis.findings).toHaveLength(0);
    expect(analysis.removed[0].why).toMatch(/singled out one respondent/);
  });

  it("refuses a field it did not ask for, rather than ignoring it", () => {
    const raw = JSON.stringify({ marketFindings: [], draft: draft(), awardTo: "S1" });
    expect(() => parse(raw)).toThrow(CopilotRefusal);
  });

  it("refuses to start in a role that would make it the decider", async () => {
    // The same shape as the evaluator's refusal on LLM_PROVIDER, and for the same reason: a module
    // that holds a key and reads every response is the obvious thing to repurpose into a scorer.
    const before = process.env.COPILOT_ROLE;
    process.env.COPILOT_ROLE = "evaluator";
    vi.resetModules();
    await expect(import("../src/modules/copilot/copilot.boundary.js")).rejects.toThrow(
      /gate\s+G8|no model can award/i,
    );
    // Empty, not undefined: `env.X = undefined` stores the string "undefined", which this gate
    // would then refuse for every later test in the file. Empty is what "unset" means to it.
    process.env.COPILOT_ROLE = before ?? "";
    vi.resetModules();
  });
});

describe("citations that have to resolve", () => {
  it("maps a resolved citation back to the real source, which the model never saw", () => {
    const outcome = resolveCitation(
      { sourceId: "S1", quote: "can ship within five working days" },
      ALIASED,
    );
    expect(outcome).toHaveProperty("resolved");
    if (!("resolved" in outcome)) throw new Error("unreachable");
    expect(outcome.resolved.sourceId).toBe(SOURCES[0].id);
    expect(outcome.resolved.label).toBe("Nordkap Components AS");
    expect(outcome.resolved.offset).toBeGreaterThan(0);
  });

  it("drops a citation to a source that was never supplied", () => {
    const outcome = resolveCitation(
      { sourceId: "S9", quote: "anything at all, at length" },
      ALIASED,
    );
    expect(outcome).toEqual({
      dropped: { reason: "unknown-source", claimedSourceId: "S9", quoteLength: 26 },
    });
  });

  it("drops a quote the source does not contain", () => {
    const outcome = resolveCitation(
      { sourceId: "S1", quote: "we offer a twenty year unconditional warranty" },
      ALIASED,
    );
    expect(outcome).toMatchObject({ dropped: { reason: "quote-not-found" } });
  });

  it("does not rescue an invented source id by searching the corpus for the words", () => {
    // Searching every source for a real quote would make the citation resolve and hide the fact
    // that the model cited something that does not exist.
    const outcome = resolveCitation(
      { sourceId: "S7", quote: "can ship within five working days" },
      ALIASED,
    );
    expect(outcome).toMatchObject({ dropped: { reason: "unknown-source" } });
  });

  it("drops a quote too short to identify anything", () => {
    expect(resolveCitation({ sourceId: "S1", quote: "in stock" }, ALIASED)).toMatchObject({
      dropped: { reason: "quote-too-short" },
    });
  });

  it("tolerates typesetting but not paraphrase", () => {
    const retypeset = resolveCitation(
      { sourceId: "S1", quote: "CAN SHIP   within five\nworking days" },
      ALIASED,
    );
    expect(retypeset).toHaveProperty("resolved");
    const paraphrased = resolveCitation(
      { sourceId: "S1", quote: "can ship inside five working days" },
      ALIASED,
    );
    expect(paraphrased).toMatchObject({ dropped: { reason: "quote-not-found" } });
  });

  it("never records the unverifiable quote itself, only its length", () => {
    const outcome = resolveCitation(
      { sourceId: "S1", quote: "we offer a twenty year unconditional warranty" },
      ALIASED,
    );
    if (!("dropped" in outcome)) throw new Error("unreachable");
    expect(JSON.stringify(outcome)).not.toMatch(/warranty/);
  });
});

describe("a fabricated citation does not survive into an analysis", () => {
  it("removes a finding whose only citation was invented, and says it did", () => {
    const raw = JSON.stringify({
      marketFindings: [
        finding({
          topic: "Warranty",
          statement: "The market offers twenty year warranties as standard.",
          citations: [{ sourceId: "S1", quote: "twenty year unconditional warranty as standard" }],
        }),
      ],
      draft: draft(),
    });
    const analysis = parse(raw);

    expect(analysis.findings).toHaveLength(0);
    expect(analysis.unresolved).toEqual([
      { reason: "quote-not-found", claimedSourceId: "S1", quoteLength: 46 },
    ]);
    expect(analysis.removed).toEqual([
      { what: "Warranty", why: "none of its citations could be found in the sources" },
    ]);
    // And the invented claim is nowhere in what a page would render.
    expect(JSON.stringify(analysis)).not.toMatch(/twenty year/);
  });

  it("removes a finding that cites a document id nobody gave it", () => {
    const raw = JSON.stringify({
      marketFindings: [
        finding({
          topic: "Invented source",
          statement: "Respondents report a consistent tooling cost.",
          citations: [{ sourceId: "S9", quote: "tooling is charged at a flat rate of 4000 EUR" }],
        }),
      ],
      draft: draft(),
    });
    const analysis = parse(raw);
    expect(analysis.findings).toHaveLength(0);
    expect(analysis.unresolved[0]).toMatchObject({
      reason: "unknown-source",
      claimedSourceId: "S9",
    });
  });

  it("keeps a finding with one real citation but shows what did not check out", () => {
    const raw = JSON.stringify({
      marketFindings: [
        finding({
          citations: [
            { sourceId: "S1", quote: "can ship within five working days" },
            { sourceId: "S2", quote: "we guarantee next day delivery nationwide" },
          ],
        }),
      ],
      draft: draft(),
    });
    const analysis = parse(raw);
    expect(analysis.findings).toHaveLength(1);
    expect(analysis.findings[0].citations).toHaveLength(1);
    expect(analysis.findings[0].unresolved).toHaveLength(1);
    expect(analysis.unresolved).toHaveLength(1);
  });

  it("drops a draft requirement nobody could check, because approving one is a single click", () => {
    const raw = JSON.stringify({
      marketFindings: [finding()],
      draft: draft({
        requirements: [
          {
            statement: "Supplier shall hold ISO 9001 certification.",
            citations: [{ sourceId: "S2", quote: "we hold ISO 9001 certification for all sites" }],
          },
        ],
      }),
    });
    const analysis = parse(raw);
    expect(analysis.draft.requirements).toHaveLength(0);
    expect(analysis.removed[0].why).toMatch(/no checkable source/);
  });
});

describe("the draft RFQ", () => {
  it("keeps criteria that fit the frozen rubric format, as a proposal only", () => {
    const analysis = parse(output());
    expect(analysis.draft.proposedCriteria).toHaveLength(2);
    expect(analysis.draft.criteriaNote).toMatch(/proposal only/i);
  });

  it("discards criteria that do not fit it, rather than repairing them", () => {
    // Normalising the weights would mean this module choosing the criteria, which is the thing G8
    // forbids. The findings still stand; the buyer sets the criteria, as they always would have.
    const analysis = parse(
      JSON.stringify({
        marketFindings: [finding()],
        draft: draft({
          proposedCriteria: [
            { id: "price", label: "Price", weightBps: 7000, direction: "lower_is_better" },
            { id: "speed", label: "Speed", weightBps: 1000, direction: "lower_is_better" },
          ],
        }),
      }),
    );
    expect(analysis.draft.proposedCriteria).toBeNull();
    expect(analysis.draft.criteriaNote).toMatch(/8000 basis points/);
    expect(analysis.findings).toHaveLength(1);
  });

  it("will not become a publishable rubric without a named approver", () => {
    const analysis = parse(output());
    const criteria = analysis.draft.proposedCriteria ?? [];
    expect(() => approveDraftCriteria(criteria, { approvedBy: "  ", approvedAt: 1 })).toThrow(
      /named person/,
    );
    const rubric = approveDraftCriteria(criteria, { approvedBy: "user_123", approvedAt: 1 });
    expect(rubric.schema).toBe("sealedrfq.rubric.v2");
    expect(rubric.criteria).toHaveLength(2);
  });
});

describe("what leaves the machine", () => {
  it("sends the text but never the document ids, filenames or organisation names", async () => {
    const model = stubModel(output());
    await analyseRfi(model, { rfiId: "rfi-1", title: "Components RFI", sources: SOURCES });

    const sent = `${model.seen?.system}\n${model.seen?.user}`;
    expect(sent).toContain("can ship within five working days");
    expect(sent).toContain("--- S1 ---");
    expect(sent).not.toContain(SOURCES[0].id);
    expect(sent).not.toContain("Nordkap Components AS");
    expect(sent).not.toContain("capability-statement.pdf");
  });

  it("records the model that answered, not the one that was asked", async () => {
    // A refusal fallback can substitute another model. Labelling the analysis with the requested id
    // would put a name on it that did not produce it.
    const analysis = await analyseRfi(stubModel(output()), {
      rfiId: "rfi-1",
      title: "Components RFI",
      sources: SOURCES,
    });
    expect(analysis.model).toBe("test-model-served");
  });
});

describe("refusals rather than something that looks like analysis", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("refuses when there is no model configured", async () => {
    const before = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "";
    const { CopilotService } = await import("../src/modules/copilot/copilot.service.js");
    const service = new CopilotService();
    expect(service.configured).toBe(false);
    await expect(service.analyse({ rfiId: "rfi-1", title: "t", sources: SOURCES })).rejects.toThrow(
      /ANTHROPIC_API_KEY is not set/,
    );
    process.env.ANTHROPIC_API_KEY = before ?? "";
  });

  it("refuses an RFI with nothing to read", async () => {
    await expect(
      analyseRfi(stubModel(output()), { rfiId: "rfi-1", title: "t", sources: [] }),
    ).rejects.toThrow(/nothing to analyse/);
  });

  it("refuses a corpus it cannot read in full rather than reading part of it", async () => {
    const big = Array.from({ length: 41 }, (_, i) => ({ ...SOURCES[0], id: `s${i}` }));
    await expect(
      analyseRfi(stubModel(output()), { rfiId: "rfi-1", title: "t", sources: big }),
    ).rejects.toThrow(/at most 40/);
  });

  it("refuses a reply that is not the JSON it asked for, without quoting it back", async () => {
    await expect(
      analyseRfi(stubModel("I am afraid I cannot help with that, S1 said 4000 units"), {
        rfiId: "rfi-1",
        title: "t",
        sources: SOURCES,
      }),
    ).rejects.toThrow(/did not return JSON/);
  });
});
