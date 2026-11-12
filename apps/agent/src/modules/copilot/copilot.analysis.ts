/**
 * The shape of what the copilot produces, and the parser that is the only way in.
 *
 * Everything the model returns is untrusted input. It arrives as text, it is parsed here, and it
 * reaches no caller until every citation has been resolved against a real source and every
 * statement that lost all of its citations has been removed. The parser is strict in both
 * directions: a missing field is a refusal, and so is an extra one.
 *
 * Note what this schema cannot express. There is no field for a supplier, no number attached to
 * one, and no ordering of anything. That is the shape half of the no-scoring boundary described in
 * `copilot.boundary.ts`, and it is why a model cannot smuggle a ranking past a prompt instruction:
 * there is nowhere to put it.
 */
import { RUBRIC_SCHEMA, type Rubric, parseRubric } from "@sealedrfq/shared";
import { CopilotRefusal, assertNoRanking } from "./copilot.boundary.js";
import {
  type AliasedSource,
  type DroppedCitation,
  type RawCitation,
  type ResolvedCitation,
  namesASource,
  resolveCitations,
} from "./copilot.citations.js";

export const ANALYSIS_SCHEMA = "sealedrfq.copilot.analysis.v1" as const;

/** A statement about what the market said, with the words it was read from. */
export type Finding = {
  topic: string;
  statement: string;
  citations: ResolvedCitation[];
  /** Citations this finding offered that did not check out. Shown, not hidden. */
  unresolved: DroppedCitation[];
};

export type DraftRequirement = {
  statement: string;
  citations: ResolvedCitation[];
  unresolved: DroppedCitation[];
};

/** A criterion in the frozen rubric format, proposed for a buyer to accept, change or discard. */
export type DraftCriterion = {
  id: string;
  label: string;
  weightBps: number;
  direction: "lower_is_better" | "higher_is_better";
};

export type DraftRfq = {
  title: string;
  scope: { statement: string; citations: ResolvedCitation[]; unresolved: DroppedCitation[] };
  requirements: DraftRequirement[];
  /**
   * Null when the model's criteria were not expressible in the frozen rubric format.
   *
   * Dropped rather than repaired. Normalising weights that do not total 10000 would mean this
   * module choosing the criteria, which is precisely what G8 forbids; an absent proposal leaves the
   * buyer doing what they were always going to have to do.
   */
  proposedCriteria: DraftCriterion[] | null;
  /** Why the criteria are as they are: a proposal to be approved, or the reason there are none. */
  criteriaNote: string;
  openQuestions: string[];
};

export type RfiAnalysis = {
  schema: typeof ANALYSIS_SCHEMA;
  /** What produced it, recorded so a reader never has to guess. */
  model: string;
  rfiId: string;
  generatedAt: number;
  sourceCount: number;
  findings: Finding[];
  draft: DraftRfq;
  /** Every citation that did not resolve, gathered for one honest count on the page. */
  unresolved: DroppedCitation[];
  /** Statements removed outright, and why. The buyer sees that something was taken away. */
  removed: { what: string; why: string }[];
};

/* ------------------------------------------------------------------ field readers */

const str = (value: unknown, where: string, max: number): string => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new CopilotRefusal(`${where} is missing or not text`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new CopilotRefusal(`${where} is ${trimmed.length} characters, over the ${max} allowed`);
  }
  return trimmed;
};

const arr = (value: unknown, where: string, max: number): unknown[] => {
  if (!Array.isArray(value)) throw new CopilotRefusal(`${where} is not a list`);
  if (value.length > max) {
    throw new CopilotRefusal(`${where} has ${value.length} entries, over the ${max} allowed`);
  }
  return value;
};

const obj = (value: unknown, where: string, allowed: string[]): Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new CopilotRefusal(`${where} is not an object`);
  }
  const extra = Object.keys(value).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    // Refused rather than ignored. An unexpected field means the model answered a question nobody
    // asked, and the interesting cases — a ranking, a score — are exactly the ones worth stopping
    // on. `assertNoRanking` names those specifically; this catches the rest.
    throw new CopilotRefusal(
      `${where} carries unexpected ${extra.map((k) => `"${k}"`).join(", ")}`,
    );
  }
  return value as Record<string, unknown>;
};

const citationList = (value: unknown, where: string): RawCitation[] =>
  arr(value, where, 8).map((entry, i) => {
    const c = obj(entry, `${where}[${i}]`, ["sourceId", "quote"]);
    return {
      sourceId: str(c.sourceId, `${where}[${i}].sourceId`, 16),
      quote: str(c.quote, `${where}[${i}].quote`, 600),
    };
  });

/**
 * An alias in prose, which means the statement is about one respondent rather than the market.
 *
 * Case-sensitive and anchored on the exact form the prompt hands out (`S1`, `S2`, …). Lowercasing it
 * would start catching real standards — "class s1 fire rating" — and a finding dropped for a false
 * positive is a finding the buyer does not get.
 */
const ALIAS_IN_PROSE = /\bS\d+\b/;

/**
 * Everything that makes a sentence about one respondent rather than about the market.
 *
 * Two ways in, and the second only became possible when documents joined the corpus: the alias the
 * prompt handed out, and the respondent's own name, which an attached quotation prints on every
 * page whether the aliasing withheld it or not. `namesASource` has the reasoning. Applied to every
 * piece of prose the model can produce — findings, requirements, scope and open questions — because
 * a gate that covers findings alone just moves the sentence.
 */
const singlesOutARespondent = (statement: string, aliased: AliasedSource[]): boolean =>
  ALIAS_IN_PROSE.test(statement) || namesASource(statement, aliased);

const SINGLED_OUT =
  "it singled out one respondent instead of describing the market, so it is not something this copilot may say";

/* ------------------------------------------------------------------ the parser */

/**
 * Parse, check and resolve in one pass, because the order matters.
 *
 * Ranking check first, so the diagnosis is the real one. Then shape. Then citations, against the
 * same aliased corpus the model was given — which is what makes a fabricated source id a detectable
 * fabrication rather than an unverifiable claim.
 */
export function parseAnalysis(
  raw: string,
  context: { rfiId: string; model: string; aliased: AliasedSource[]; now?: number },
): RfiAnalysis {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(raw));
  } catch {
    // Deliberately not the parser's message: it quotes the offending text, and the offending text
    // is a model's answer about somebody's confidential response.
    throw new CopilotRefusal("the model did not return JSON this module can read");
  }

  assertNoRanking(parsed);

  const root = obj(parsed, "output", ["marketFindings", "draft"]);
  const unresolved: DroppedCitation[] = [];
  const removed: { what: string; why: string }[] = [];

  const findings: Finding[] = [];
  for (const [i, entry] of arr(root.marketFindings, "output.marketFindings", 12).entries()) {
    const f = obj(entry, `marketFindings[${i}]`, ["topic", "statement", "citations"]);
    const topic = str(f.topic, `marketFindings[${i}].topic`, 120);
    const statement = str(f.statement, `marketFindings[${i}].statement`, 1200);

    if (singlesOutARespondent(statement, context.aliased)) {
      removed.push({ what: topic, why: SINGLED_OUT });
      continue;
    }

    const { resolved, dropped } = resolveCitations(
      citationList(f.citations, `marketFindings[${i}].citations`),
      context.aliased,
    );
    unresolved.push(...dropped);
    if (resolved.length === 0) {
      removed.push({ what: topic, why: "none of its citations could be found in the sources" });
      continue;
    }
    findings.push({ topic, statement, citations: resolved, unresolved: dropped });
  }

  const d = obj(root.draft, "output.draft", [
    "title",
    "scope",
    "requirements",
    "proposedCriteria",
    "openQuestions",
  ]);
  const scopeRaw = obj(d.scope, "draft.scope", ["statement", "citations"]);
  const scope = resolveCitations(
    citationList(scopeRaw.citations, "draft.scope.citations"),
    context.aliased,
  );
  unresolved.push(...scope.dropped);

  const requirements: DraftRequirement[] = [];
  for (const [i, entry] of arr(d.requirements, "draft.requirements", 20).entries()) {
    const r = obj(entry, `draft.requirements[${i}]`, ["statement", "citations"]);
    const statement = str(r.statement, `draft.requirements[${i}].statement`, 600);
    if (singlesOutARespondent(statement, context.aliased)) {
      // Worse here than in a finding: a requirement written around one respondent's answer is a
      // requirement only that respondent can meet, and a buyer approving the draft would publish it.
      removed.push({ what: statement.slice(0, 80), why: SINGLED_OUT });
      continue;
    }
    const { resolved, dropped } = resolveCitations(
      citationList(r.citations, `draft.requirements[${i}].citations`),
      context.aliased,
    );
    unresolved.push(...dropped);
    if (resolved.length === 0) {
      // A requirement is a thing a supplier will be held to. An unsourced one in a draft a buyer is
      // about to approve is worse than a missing one, because approving it is one click.
      removed.push({
        what: statement.slice(0, 80),
        why: "a draft requirement with no checkable source is not safe to put in front of a buyer for approval",
      });
      continue;
    }
    requirements.push({ statement, citations: resolved, unresolved: dropped });
  }

  const criteria = readCriteria(d.proposedCriteria);

  // Blanked rather than dropped, because the schema has exactly one scope and a draft without one
  // is still a draft worth showing. The page prints "none proposed" and the removal says why.
  let scopeStatement = str(scopeRaw.statement, "draft.scope.statement", 2000);
  if (singlesOutARespondent(scopeStatement, context.aliased)) {
    removed.push({ what: "the draft's scope", why: SINGLED_OUT });
    scopeStatement = "";
  }

  const openQuestions: string[] = [];
  for (const [i, q] of arr(d.openQuestions, "draft.openQuestions", 10).entries()) {
    const question = str(q, `draft.openQuestions[${i}]`, 300);
    if (singlesOutARespondent(question, context.aliased)) {
      removed.push({ what: question.slice(0, 80), why: SINGLED_OUT });
      continue;
    }
    openQuestions.push(question);
  }

  return {
    schema: ANALYSIS_SCHEMA,
    model: context.model,
    rfiId: context.rfiId,
    generatedAt: context.now ?? Math.floor(Date.now() / 1000),
    sourceCount: context.aliased.length,
    findings,
    draft: {
      title: str(d.title, "draft.title", 200),
      scope: {
        statement: scopeStatement,
        citations: scope.resolved,
        unresolved: scope.dropped,
      },
      requirements,
      proposedCriteria: criteria.criteria,
      criteriaNote: criteria.note,
      openQuestions,
    },
    unresolved,
    removed,
  };
}

/**
 * Read the proposed criteria, and check them against the frozen rubric format rather than our own.
 *
 * `parseRubric` is the authority on what a rubric may be — weights totalling exactly 10000, no
 * duplicate ids — and running the proposal through it here means a draft can never carry criteria
 * that would be refused later, after a buyer had approved them. Failure drops the proposal and says
 * why; it does not fail the analysis, because the findings are still worth reading and the buyer was
 * always going to set the criteria themselves.
 */
function readCriteria(value: unknown): { criteria: DraftCriterion[] | null; note: string } {
  if (value === undefined || value === null) {
    return { criteria: null, note: "The copilot proposed no criteria. You set them." };
  }
  try {
    const criteria = arr(value, "draft.proposedCriteria", 10).map((entry, i): DraftCriterion => {
      const c = obj(entry, `draft.proposedCriteria[${i}]`, [
        "id",
        "label",
        "weightBps",
        "direction",
      ]);
      const direction = str(c.direction, `draft.proposedCriteria[${i}].direction`, 32);
      if (direction !== "lower_is_better" && direction !== "higher_is_better") {
        throw new CopilotRefusal(`criterion ${i} has an unknown direction "${direction}"`);
      }
      if (typeof c.weightBps !== "number" || !Number.isInteger(c.weightBps)) {
        throw new CopilotRefusal(`criterion ${i} has a non-integer weight`);
      }
      return {
        id: str(c.id, `draft.proposedCriteria[${i}].id`, 64),
        label: str(c.label, `draft.proposedCriteria[${i}].label`, 120),
        weightBps: c.weightBps,
        direction,
      };
    });
    if (criteria.length === 0) {
      return { criteria: null, note: "The copilot proposed no criteria. You set them." };
    }
    // Validated, never hashed. See approveDraftCriteria for why that distinction is the whole point.
    parseRubric({ schema: RUBRIC_SCHEMA, version: 1, criteria });
    return {
      criteria,
      note: "A proposal only. Nothing is published or hashed until you approve it, and the copilot cannot do that.",
    };
  } catch (e) {
    return {
      criteria: null,
      note: `The copilot's criteria were discarded because they do not fit the published rubric format (${e instanceof Error ? e.message : "unknown reason"}). You set them.`,
    };
  }
}

/**
 * Turn an approved draft's criteria into a publishable rubric.
 *
 * The only route from a draft to something that can be hashed and bound to a tender, and it takes
 * an approver. Nothing in this module calls it: the copilot produces the proposal and a person
 * carries it across this line, which is what "AI cannot change criteria" has to mean in code rather
 * than in a comment. An empty approver is refused, because a blank name would make the record of
 * who approved it worthless.
 */
export function approveDraftCriteria(
  criteria: DraftCriterion[],
  approval: { approvedBy: string; approvedAt: number },
): Rubric {
  if (!approval.approvedBy.trim()) {
    throw new CopilotRefusal(
      "a draft rubric can only be approved by a named person, so that the record says who set the criteria",
    );
  }
  return parseRubric({ schema: RUBRIC_SCHEMA, version: 1, criteria });
}

/**
 * Find the JSON object in the model's reply.
 *
 * Models wrap JSON in prose or a fenced block often enough that failing on it would be a flaky
 * integration rather than a safety property. The braces are located, not the content guessed: if
 * there is no object, the caller gets the refusal above.
 */
function extractJson(raw: string): string {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return raw;
  return raw.slice(start, end + 1);
}
