/**
 * The buyer copilot, as the web app is allowed to see it.
 *
 * The analysis is produced by the agent service (`apps/agent/src/modules/copilot`), which holds the
 * API key and the prompt. This file is the half that runs where the data lives: it builds the corpus
 * out of what this tenant may actually read, asks the agent, and then **checks the answer again
 * before anything reaches a page**.
 *
 * The second check is the point of this file. The agent already resolves every citation against the
 * sources it was given, and this re-resolves every one against the sources *this request* can read.
 * Those are independent facts: the first says the model did not invent a quote, the second says the
 * thing being displayed is backed by a row this user is entitled to, verified on the machine that is
 * about to render it. A display-time gate that trusts its producer is not a gate — if the agent were
 * misconfigured, replaced, or pointed at the wrong deployment, this is the layer that notices.
 *
 * The citation logic is therefore deliberately duplicated rather than shared. `apps/web` cannot
 * import from `apps/agent`, and even if it could, one implementation used twice would be one gate
 * claiming to be two.
 */
import { AGENT_URL, agentConfigError } from "@/lib/agent";

/** A source the copilot may read: an RFI response body, or a document's extracted text. */
export type AnalysisSource = {
  id: string;
  kind: "document" | "response";
  /** What a buyer sees next to a citation. Stays here: the agent is sent aliases, not names. */
  label: string;
  text: string;
};

export type VerifiedCitation = {
  sourceId: string;
  kind: "document" | "response";
  label: string;
  quote: string;
};

export type RejectReason = "unknown-source" | "quote-too-short" | "quote-not-found";

export type RejectedCitation = {
  reason: RejectReason;
  claimedSourceId: string;
  /** The length of the unverifiable quote, never the quote: it is a sentence about somebody's bid. */
  quoteLength: number;
};

export type VerifiedStatement = {
  statement: string;
  citations: VerifiedCitation[];
  rejected: RejectedCitation[];
};

export type VerifiedFinding = VerifiedStatement & { topic: string };

export type VerifiedCriterion = {
  id: string;
  label: string;
  weightBps: number;
  direction: "lower_is_better" | "higher_is_better";
};

export type VerifiedAnalysis = {
  /** The model that answered, as the agent reported it. Displayed, never assumed. */
  model: string;
  generatedAt: number;
  findings: VerifiedFinding[];
  draft: {
    title: string;
    scope: VerifiedStatement;
    requirements: VerifiedStatement[];
    proposedCriteria: VerifiedCriterion[] | null;
    criteriaNote: string;
    openQuestions: string[];
  };
  /** Every citation this layer rejected, so the page can say how many and why. */
  rejected: RejectedCitation[];
  /** What the agent itself removed, and why. Passed through so nothing disappears silently. */
  removed: { what: string; why: string }[];
};

export class CopilotDisplayError extends Error {}

/* ---------------------------------------------------------------- the no-scoring display gate */

/**
 * Keys that may not appear in anything this page renders, at any depth.
 *
 * The same list the agent refuses on, applied again here for the same reason the citations are
 * re-resolved: gate G8 says AI cannot award or change criteria, and a boundary enforced only in the
 * process that produces the output is a boundary that stops existing the moment that process is
 * wrong. A page that rendered a `score` would be the visible failure, so the page is where the last
 * check belongs.
 */
const FORBIDDEN_KEYS = new Set([
  "score",
  "scores",
  "scoring",
  "scored",
  "rank",
  "ranks",
  "ranking",
  "ranked",
  "rating",
  "ratings",
  "points",
  "totalbps",
  "winner",
  "winners",
  "award",
  "awards",
  "awarded",
  "recommend",
  "recommended",
  "recommendation",
  "recommendations",
  "shortlist",
  "shortlisted",
  "preferred",
  "best",
  "verdict",
  "decision",
  "selection",
  "selected",
  "evaluation",
  "comparison",
  "supplier",
  "suppliers",
  "bidder",
  "bidders",
  "vendor",
  "vendors",
]);

const normaliseKey = (key: string) => key.replace(/[^a-z0-9]/gi, "").toLowerCase();

export function assertNothingRanked(value: unknown, path = "analysis"): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNothingRanked(item, `${path}[${i}]`));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(normaliseKey(key))) {
      throw new CopilotDisplayError(
        `the analysis carries "${key}" at ${path}.${key}, which would score or rank a respondent. ` +
          "Nothing here may do that, so none of it is shown.",
      );
    }
    assertNothingRanked(child, `${path}.${key}`);
  }
}

/* ---------------------------------------------------------------- citations, checked again */

/** Minimum length for a citation to be evidence rather than decoration. See the agent's copy. */
const MIN_QUOTE_LENGTH = 16;

/** Folds away typesetting and nothing else, so paraphrase still fails to match. */
export function normaliseQuote(text: string): string {
  return text
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐-―]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function verifyCitations(
  value: unknown,
  byId: Map<string, AnalysisSource>,
): { citations: VerifiedCitation[]; rejected: RejectedCitation[] } {
  const citations: VerifiedCitation[] = [];
  const rejected: RejectedCitation[] = [];
  if (!Array.isArray(value)) return { citations, rejected };

  for (const entry of value.slice(0, 8)) {
    const c = entry as { sourceId?: unknown; quote?: unknown } | null;
    const claimedSourceId = typeof c?.sourceId === "string" ? c.sourceId : "";
    const quote = typeof c?.quote === "string" ? c.quote : "";
    const needle = normaliseQuote(quote);
    const reject = (reason: RejectReason) =>
      rejected.push({ reason, claimedSourceId, quoteLength: needle.length });

    const source = byId.get(claimedSourceId);
    if (!source) {
      // No search of the other sources for the words. Finding them elsewhere would make an invented
      // reference resolve, which is the exact failure this is here to catch.
      reject("unknown-source");
      continue;
    }
    if (needle.length < MIN_QUOTE_LENGTH) {
      reject("quote-too-short");
      continue;
    }
    if (!normaliseQuote(source.text).includes(needle)) {
      reject("quote-not-found");
      continue;
    }
    citations.push({
      sourceId: source.id,
      kind: source.kind,
      label: source.label,
      quote: quote.trim(),
    });
  }
  return { citations, rejected };
}

const text = (value: unknown, max: number): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

/**
 * Turn whatever the agent returned into something safe to render, or refuse.
 *
 * Every statement that ends with no verified citation is dropped and recorded in `removed`. That is
 * stricter than it looks: it means a buyer never reads an unsourced sentence on this page, and the
 * count of what was taken away is shown next to what was kept.
 */
export function verifyAnalysis(raw: unknown, sources: AnalysisSource[]): VerifiedAnalysis {
  assertNothingRanked(raw);

  const a = raw as Record<string, unknown> | null;
  if (!a || typeof a !== "object") {
    throw new CopilotDisplayError("the agent did not return an analysis this app can read");
  }
  const byId = new Map(sources.map((s) => [s.id, s]));
  const rejected: RejectedCitation[] = [];
  const removed: { what: string; why: string }[] = [];

  for (const entry of Array.isArray(a.removed) ? a.removed : []) {
    const r = entry as { what?: unknown; why?: unknown };
    removed.push({ what: text(r.what, 200), why: text(r.why, 300) });
  }

  const findings: VerifiedFinding[] = [];
  for (const entry of Array.isArray(a.findings) ? a.findings.slice(0, 12) : []) {
    const f = entry as Record<string, unknown>;
    const topic = text(f.topic, 120);
    const statement = text(f.statement, 1200);
    const checked = verifyCitations(f.citations, byId);
    rejected.push(...checked.rejected);
    if (!statement || checked.citations.length === 0) {
      removed.push({
        what: topic || "an unnamed finding",
        why: "nothing it cited could be found in this request's own sources, checked again here",
      });
      continue;
    }
    findings.push({ topic, statement, citations: checked.citations, rejected: checked.rejected });
  }

  const d = (a.draft ?? {}) as Record<string, unknown>;
  const scopeRaw = (d.scope ?? {}) as Record<string, unknown>;
  const scopeChecked = verifyCitations(scopeRaw.citations, byId);
  rejected.push(...scopeChecked.rejected);

  const requirements: VerifiedStatement[] = [];
  for (const entry of Array.isArray(d.requirements) ? d.requirements.slice(0, 20) : []) {
    const r = entry as Record<string, unknown>;
    const statement = text(r.statement, 600);
    const checked = verifyCitations(r.citations, byId);
    rejected.push(...checked.rejected);
    if (!statement || checked.citations.length === 0) {
      removed.push({
        what: statement.slice(0, 80) || "an unnamed requirement",
        why: "a requirement with no checkable source is not safe to put in front of a buyer for approval",
      });
      continue;
    }
    requirements.push({ statement, citations: checked.citations, rejected: checked.rejected });
  }

  return {
    model: text(a.model, 64) || "unrecorded",
    generatedAt: typeof a.generatedAt === "number" ? a.generatedAt : 0,
    findings,
    draft: {
      title: text(d.title, 200),
      scope: {
        statement: text(scopeRaw.statement, 2000),
        citations: scopeChecked.citations,
        rejected: scopeChecked.rejected,
      },
      requirements,
      proposedCriteria: readCriteria(d.proposedCriteria),
      criteriaNote: text(d.criteriaNote, 400),
      openQuestions: (Array.isArray(d.openQuestions) ? d.openQuestions.slice(0, 10) : [])
        .map((q) => text(q, 300))
        .filter(Boolean),
    },
    rejected,
    removed,
  };
}

/**
 * Read the proposed criteria, or treat them as absent.
 *
 * Checked against the frozen rubric format's own rule — weights totalling exactly 10000 — because a
 * proposal that could not be published is a proposal a buyer should not be invited to approve.
 * Nothing here repairs it: setting the criteria is the buyer's act, and that is what G8 means.
 */
function readCriteria(value: unknown): VerifiedCriterion[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const criteria: VerifiedCriterion[] = [];
  for (const entry of value.slice(0, 10)) {
    const c = entry as Record<string, unknown>;
    const direction = c.direction;
    if (direction !== "lower_is_better" && direction !== "higher_is_better") return null;
    if (typeof c.weightBps !== "number" || !Number.isInteger(c.weightBps)) return null;
    const id = text(c.id, 64);
    const label = text(c.label, 120);
    if (!id || !label) return null;
    criteria.push({ id, label, weightBps: c.weightBps, direction });
  }
  if (criteria.reduce((n, c) => n + c.weightBps, 0) !== 10_000) return null;
  const ids = criteria.map((c) => c.id);
  if (ids.some((id, i) => ids.indexOf(id) !== i)) return null;
  return criteria;
}

/** What to tell a buyer about a citation this layer threw away. */
export function describeRejection(r: RejectedCitation): string {
  switch (r.reason) {
    case "unknown-source":
      return "cited a source that is not part of this request";
    case "quote-too-short":
      return "cited a quote too short to identify anything";
    case "quote-not-found":
      return `cited ${r.quoteLength} characters that do not appear in the source it named`;
  }
}

/* ---------------------------------------------------------------- asking the agent */

export type CopilotResult =
  | { status: "ok"; analysis: VerifiedAnalysis }
  | { status: "unavailable"; reason: string };

/**
 * Ask the agent for an analysis of one RFI.
 *
 * Server-only: it sends the bearer token and the response text, neither of which may reach a
 * browser. Every failure comes back as a sentence rather than an exception, because the page's job
 * when this does not work is to say so — an empty analysis rendered as "the market said nothing"
 * would be the worst outcome available.
 *
 * What leaves this machine on a call: the RFI's title and every source's full text, to the agent,
 * which forwards the text (and not the ids, filenames or organisation names) to the model.
 */
export async function requestAnalysis(input: {
  rfiId: string;
  title: string;
  sources: AnalysisSource[];
}): Promise<CopilotResult> {
  if (agentConfigError) return { status: "unavailable", reason: agentConfigError };
  const token = process.env.AGENT_API_TOKEN?.trim();
  if (!token) {
    return {
      status: "unavailable",
      reason:
        "AGENT_API_TOKEN is not set on this deployment, so this app cannot ask the agent for an analysis.",
    };
  }
  if (input.sources.length === 0) {
    return {
      status: "unavailable",
      reason: "There is nothing to analyse yet: this RFI has no responses.",
    };
  }

  let res: Response;
  try {
    res = await fetch(`${AGENT_URL}/copilot/rfi-analysis`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
      cache: "no-store",
      // A model call on a dozen documents is slow. Longer than the read paths, shorter than the
      // agent's own budget, so this gives up before the agent does and the page can say why.
      signal: AbortSignal.timeout(240_000),
    });
  } catch {
    // Not the thrown message: the request body is somebody's confidential response, and a fetch
    // error can carry it in a cause chain.
    return { status: "unavailable", reason: "The agent could not be reached." };
  }

  const body = (await res.json().catch(() => null)) as {
    analysis?: unknown;
    message?: unknown;
  } | null;

  if (!res.ok) {
    // 422 and 503 from the agent carry a reason written for a person; anything else gets a status.
    const message = typeof body?.message === "string" ? body.message : "";
    if ((res.status === 422 || res.status === 503) && message) {
      return { status: "unavailable", reason: message };
    }
    if (res.status === 401) {
      return {
        status: "unavailable",
        reason: "The agent did not accept this app's token (AGENT_API_TOKEN).",
      };
    }
    if (res.status === 404) {
      return {
        status: "unavailable",
        reason:
          "The agent URL is not pointing at an agent that has the copilot. Check NEXT_PUBLIC_AGENT_URL.",
      };
    }
    return { status: "unavailable", reason: `The agent returned ${res.status}.` };
  }

  try {
    return { status: "ok", analysis: verifyAnalysis(body?.analysis, input.sources) };
  } catch (e) {
    return {
      status: "unavailable",
      reason:
        e instanceof CopilotDisplayError
          ? e.message
          : "The agent's answer did not survive this app's own checks, so none of it is shown.",
    };
  }
}

/**
 * Build the corpus from the responses this tenant can read. One source per response.
 *
 * `org_name` is null when the counterparty's organization row is unreadable. The label is only ever
 * shown to the buyer — the model receives aliases, never these — so an unnamed respondent must not
 * drop its response from the corpus. Losing a bid from the analysis because its author's name could
 * not be rendered would repeat, one layer up, the inner-join bug 0020 exists to fix.
 */
export function sourcesFromResponses(
  responses: { id: string; org_name: string | null; body: string }[],
): AnalysisSource[] {
  return responses
    .filter((r) => r.body.trim().length > 0)
    .map((r) => ({
      id: r.id,
      kind: "response" as const,
      label: r.org_name ?? "Supplier (name not shared)",
      text: r.body,
    }));
}
