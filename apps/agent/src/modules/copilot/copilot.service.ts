/**
 * The buyer copilot: one RFI analysis and a draft RFQ, both with citations that resolve.
 *
 * What it is for. A buyer runs an RFI, suppliers answer, documents pile up, and the question is
 * "what did the market actually say, and what should the tender ask for?". That is reading work, and
 * reading unstructured prose is the one place a model earns its place in this system. What it must
 * not become is the thing that decides: the draft is a draft, the buyer edits and approves it, and
 * no number here can be used to sort a supplier. `copilot.boundary.ts` has the three gates.
 *
 * What leaves the machine. When a model is configured, one HTTPS request to the Claude Messages API
 * carries the static prompt below, the RFI's title, and the full extracted text of every source the
 * caller supplied. It does not carry the document ids, the filenames, the responding organisations'
 * names, or anything about the buyer: sources are aliased `S1`, `S2`, … and the mapping stays here.
 * Nothing is sent unless a model is configured and a caller asked for an analysis. The texts are
 * never logged and never written to disk; `copilot.model.ts` keeps them out of error messages too.
 */
import { Injectable, Logger } from "@nestjs/common";
import { type RfiAnalysis, parseAnalysis } from "./copilot.analysis.js";
import { CopilotRefusal } from "./copilot.boundary.js";
import { type CopilotSource, aliasSources } from "./copilot.citations.js";
import { type CopilotModel, copilotModelFromEnv } from "./copilot.model.js";

/**
 * Enough respondents for a real RFI, and a cap so a runaway corpus is a sentence rather than a bill.
 *
 * Over either limit the request is refused and the buyer is told to narrow it. Truncating would be
 * the other option and it is the wrong one: an analysis of the first twenty responses, presented as
 * an analysis of the market, is a quiet lie about what was read.
 */
const MAX_SOURCES = 40;
const MAX_CORPUS_CHARS = 1_200_000;

const SYSTEM_PROMPT = `You are a procurement analyst. You read responses to a buyer's request for information (RFI), and documents attached to it, and produce two things, both of which the buyer will read, edit and approve before anything is published: an analysis of what the market said, and a draft request for quotation.

You must not:
- score, rate, rank, grade or order the respondents, or produce any number attached to one of them;
- name, prefer, shortlist, recommend or exclude any respondent;
- say which response is best, strongest, most competitive, cheapest or lowest risk;
- decide what a tender will be scored on. Criteria you propose are a suggestion the buyer will change.

Sources are identified only as S1, S2, and so on. Some are written answers and some are attached documents, and you are not told which is which. You do not know who wrote any of them. Never write about an individual source: write about the market. "Four of six sources quote from stock" is a finding. "S3 quotes from stock" is not, and will be discarded.

An attached document may print a company's name in its own text — a letterhead, a footer, an email address. That is not an invitation to use it. Never repeat such a name and never write about that company: a statement naming anybody is discarded, whole, however well it is sourced.

Every statement you make must carry at least one citation. A citation names one source and quotes a span copied from it word for word. Never paraphrase inside a quote, never join text from two places into one quote, and never cite a source id you were not given. If you cannot cite a statement, do not make it.

Reply with one JSON object and no other text, in exactly this shape:

{
  "marketFindings": [
    { "topic": "short label", "statement": "what the market said", "citations": [{ "sourceId": "S1", "quote": "verbatim span" }] }
  ],
  "draft": {
    "title": "a title for the tender",
    "scope": { "statement": "what the buyer should ask to be supplied", "citations": [{ "sourceId": "S1", "quote": "verbatim span" }] },
    "requirements": [
      { "statement": "one requirement a supplier would be held to", "citations": [{ "sourceId": "S2", "quote": "verbatim span" }] }
    ],
    "proposedCriteria": [
      { "id": "unit_price", "label": "Unit price", "weightBps": 5000, "direction": "lower_is_better" }
    ],
    "openQuestions": ["something the RFI did not answer"]
  }
}

Weights are basis points and must total exactly 10000. "direction" is "lower_is_better" or "higher_is_better". Add no other fields.`;

/**
 * Run the analysis against a supplied model.
 *
 * A free function taking the model, rather than a method reaching for one, so every test in
 * `test/copilot.test.ts` runs offline against a stub — the same arrangement that lets the evaluator
 * be tested without a key.
 */
export async function analyseRfi(
  model: CopilotModel,
  input: { rfiId: string; title: string; sources: CopilotSource[]; now?: number },
): Promise<RfiAnalysis> {
  if (input.sources.length === 0) {
    throw new CopilotRefusal(
      "there is nothing to analyse: this RFI has no responses or documents the copilot can read",
    );
  }
  if (input.sources.length > MAX_SOURCES) {
    throw new CopilotRefusal(
      [
        `this RFI has ${input.sources.length} sources and the copilot reads at most ${MAX_SOURCES}`,
        "at once. It refuses rather than reading some of them and calling the result an analysis",
        "of the market.",
      ].join(" "),
    );
  }
  const size = input.sources.reduce((n, s) => n + s.text.length, 0);
  if (size > MAX_CORPUS_CHARS) {
    throw new CopilotRefusal(
      [
        `these sources come to ${Math.round(size / 1000)}k characters, over the`,
        `${Math.round(MAX_CORPUS_CHARS / 1000)}k the copilot reads at once. Narrow the selection:`,
        "a partial read presented as a full one would be worse.",
      ].join(" "),
    );
  }

  const aliased = aliasSources(input.sources);
  const user = [
    `RFI: ${input.title}`,
    "",
    ...aliased.map(({ alias, source }) => `--- ${alias} ---\n${source.text.trim()}`),
  ].join("\n\n");

  const { text, model: served } = await model.complete({ system: SYSTEM_PROMPT, user });
  // The model that *answered*, not the one that was asked. A refusal fallback can substitute
  // another, and an analysis labelled with a model that did not produce it is the mistake this
  // repository already made once on-chain.
  return parseAnalysis(text, { rfiId: input.rfiId, model: served, aliased, now: input.now });
}

@Injectable()
export class CopilotService {
  private readonly log = new Logger(CopilotService.name);
  private readonly model = copilotModelFromEnv();

  /** Whether this deployment can produce an analysis at all, for a caller that wants to say so. */
  get configured(): boolean {
    return this.model !== null;
  }

  async analyse(input: {
    rfiId: string;
    title: string;
    sources: CopilotSource[];
  }): Promise<RfiAnalysis> {
    if (!this.model) {
      throw new CopilotRefusal(
        "the buyer copilot is not configured on this deployment: ANTHROPIC_API_KEY is not set. " +
          "It produces nothing rather than something that looks like an analysis.",
      );
    }
    // Counts and sizes only. The sources are supplier responses to an RFI: commercially sensitive,
    // owned by whoever wrote them, and not this service's to write into a log file.
    this.log.log(`analysing RFI ${input.rfiId}: ${input.sources.length} sources`);
    const analysis = await this.analyseWith(this.model, input);
    if (analysis.unresolved.length > 0) {
      this.log.warn(
        `RFI ${input.rfiId}: ${analysis.unresolved.length} citation(s) did not resolve and were dropped`,
      );
    }
    return analysis;
  }

  /** Separated so the service's logging and refusals can be tested without a network. */
  analyseWith(
    model: CopilotModel,
    input: { rfiId: string; title: string; sources: CopilotSource[]; now?: number },
  ): Promise<RfiAnalysis> {
    return analyseRfi(model, input);
  }
}
