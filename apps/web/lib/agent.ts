/**
 * Read-side client for the agent service (indexer + evaluator + audit).
 *
 * The web app never depends on it to *act*: awards and milestone decisions are sent from the
 * user's own wallet straight to the contracts. The agent supplies the reasoning behind a
 * recommendation and the audit check, so if it is down the dApp still works — it just cannot show
 * the memo.
 */
/**
 * Where the agent lives.
 *
 * `??` only falls back on null or undefined, so a variable set to an empty string — which is what a
 * blank field in a hosting dashboard produces — left this as "" and every call went to the site's
 * own origin. The deployment answered 404 for each one, and because the read path swallows failures
 * the whole thing looked like an agent that had simply never indexed anything. Blank now counts as
 * unset, and anything that is not an absolute http(s) URL is rejected rather than quietly joined to
 * a relative path.
 */
function resolveBase(): { url: string; misconfigured: boolean } {
  const raw = process.env.NEXT_PUBLIC_AGENT_URL?.trim();
  if (!raw) {
    // No value at all is normal in local development and wrong anywhere else.
    return { url: "http://127.0.0.1:4020", misconfigured: false };
  }
  if (!/^https?:\/\//i.test(raw)) return { url: "", misconfigured: true };
  return { url: raw.replace(/\/+$/, ""), misconfigured: false };
}

const { url: BASE, misconfigured: AGENT_MISCONFIGURED } = resolveBase();

/** Human-readable reason the agent cannot be reached, or null when it is configured sanely. */
export const agentConfigError = AGENT_MISCONFIGURED
  ? "NEXT_PUBLIC_AGENT_URL is not an absolute http(s) URL, so the agent cannot be reached."
  : null;

export type Evaluation = {
  evaluated: boolean;
  /** Anchored on-chain, but this agent does not hold the memo (e.g. a script or another operator). */
  anchoredOnly?: boolean;
  actor?: `0x${string}`;
  model?: string;
  kind?: string;
  winner?: `0x${string}` | null;
  payloadHash?: `0x${string}`;
  tx?: string;
  memo?: {
    model: string;
    rationale: string;
    rubricHash: `0x${string}`;
    ts: number;
    decision: { outcome: string; bidder?: `0x${string}`; amount?: string };
    scores: {
      bidder: `0x${string}`;
      price: string;
      deliverySeconds: number;
      criteria: Record<string, number>;
      totalBps: number;
      redFlags: string[];
      /** Buyer requirements a bid cannot prove; present only when the buyer stated some. */
      unverified?: string[];
    }[];
  };
};

export type AuditResult = {
  /**
   * verified = memo matches the anchor; mismatch = altered; anchored-only = memo held elsewhere;
   * none = the agent looked and found no anchor; unanswered = we never got to ask.
   *
   * The last one is this app's, not the agent's. Everything else on this type is the agent
   * reporting what the chain holds, and `none` is a finding: it looked, and nothing is anchored.
   * An agent that cannot be reached has found nothing, which is a different sentence, and for two
   * months the page said the first when it meant the second.
   */
  state?: "verified" | "mismatch" | "anchored-only" | "none" | "unanswered";
  verified: boolean;
  reason?: string;
  kind?: string;
  computedHash?: `0x${string}`;
  anchoredHash?: `0x${string}`;
  anchoredBy?: `0x${string}`;
  anchoredAt?: number;
  model?: string;
  tx?: string;
  memo?: unknown;
};

/**
 * A read, with the failure available to the caller that wants it.
 *
 * `fallback` is the quiet path and stays the default: most of what the agent adds is a nicety, and
 * a board with no memo on it is better than an error page. `onFail` is for the reads where a
 * missing answer is itself the information — where "we could not ask" must not be rendered as
 * "there is nothing to find". It is handed a sentence naming which of the three failures happened,
 * because an agent that timed out, one that answered 500 and one whose URL is wrong lead a reader
 * to three different next steps.
 */
async function get<T>(path: string, fallback: T, onFail?: (detail: string) => T): Promise<T> {
  // Knowable without a request, and the only failure that is ours rather than the agent's.
  if (agentConfigError && onFail) return onFail(agentConfigError);
  try {
    const res = await fetch(`${BASE}${path}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      return onFail ? onFail(`the agent answered ${res.status} rather than a result`) : fallback;
    }
    return (await res.json()) as T;
  } catch (e) {
    // the agent is optional; the chain remains the source of truth
    if (!onFail) return fallback;
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return onFail(
      timedOut
        ? "the agent did not answer within four seconds"
        : "the agent could not be reached at all",
    );
  }
}

async function post<T>(path: string): Promise<T | { error: string }> {
  if (agentConfigError) return { error: agentConfigError };
  try {
    const res = await fetch(`${BASE}${path}`, {
      method: "POST",
      signal: AbortSignal.timeout(60_000),
    });
    // 402 is the x402 paywall, not a fault: the evaluation endpoint is sold, and a browser has no
    // way to sign a USDC authorisation. Say what actually happens next rather than a bare status.
    if (res.status === 402) {
      return {
        error:
          "this evaluation is a paid endpoint. The evaluator scores every RFQ on its own once the reveal window closes, so no action is needed — or pay for it now with the x402 buyer tool.",
      };
    }
    if (res.status === 404) {
      return {
        error:
          "the agent URL is not pointing at the agent (404). Check NEXT_PUBLIC_AGENT_URL on the deployment.",
      };
    }
    // Guard, not an unconditional return: without it the success path below is unreachable and a
    // request that worked is reported as a failure.
    if (!res.ok) return { error: `agent returned ${res.status}` };
    return (await res.json()) as T;
  } catch (e) {
    return { error: e instanceof Error ? e.message : "agent unreachable" };
  }
}

export type IndexedRfq = {
  rfq?: { metadataURI?: string } | null;
  milestones?: {
    idx: number;
    state: string;
    reason?: string | null;
    deliverable?: string | null;
    automatic?: boolean | null;
  }[];
};

/** Where a stored tender document can be fetched from. Empty when the agent is not configured. */
export const documentUrl = (sha256: string) => (BASE ? `${BASE}/documents/${sha256}` : "");

/**
 * Hand a tender document to the agent and get back the hash to publish.
 *
 * The agent is storage, not an authority: it keys files by the sha256 of their own bytes, and that
 * hash goes into the RFQ metadata whose own hash the chain fixes. Anyone downloading later re-hashes
 * what they received. An upload that fails is therefore recoverable — the buyer can still publish
 * the hash and send the file by hand, which is what happened before this existed.
 */
export async function uploadDocument(
  file: File,
): Promise<{ sha256: `0x${string}`; url: string } | { error: string }> {
  if (agentConfigError) return { error: agentConfigError };
  try {
    const res = await fetch(`${BASE}/documents`, {
      method: "POST",
      headers: { "content-type": file.type || "application/octet-stream" },
      body: file,
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await res.json().catch(() => null)) as {
      sha256?: string;
      message?: string;
    } | null;
    if (!res.ok || !body?.sha256) {
      return { error: body?.message ?? `the agent refused the file (${res.status})` };
    }
    return { sha256: body.sha256 as `0x${string}`, url: documentUrl(body.sha256) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "could not reach the agent" };
  }
}

/** A duration with the denominator it was measured over. Never a figure without its `n`. */
export type Latency = { n: number; medianHours: number | null };

export type TrackRecord = {
  address: string;
  asSupplier: {
    bidsPlaced: number;
    bidsRevealed: number;
    bidsAbandoned: number;
    awards: number;
    engagementsCompleted: number;
    milestonesDelivered: number;
    milestonesRejected: number;
    rejectionsDisputed: number;
    engagementsAbandoned: number;
  };
  asBuyer: {
    rfqsPosted: number;
    rfqsAwarded: number;
    /** Bids were committed and the buyer walked away. Not a tender nobody bid on — that is below. */
    rfqsClosedWithoutAward: number;
    rfqsNobodyBidOn: number;
    milestonesAcceptedOnTime: number;
    milestonesLeftToAutoRelease: number;
    receiptsConfirmed: number;
    receiptsNeverConfirmed: number;
    deliveryExtensionsGranted: number;
    rejectionsDisputed: number;
    rejectionsUnchallenged: number;
    /** Never summed with the other: the clock paying on silence is not the buyer doing anything. */
    acceptedLatency: Latency;
    autoReleasedLatency: Latency;
  };
};

const NO_LATENCY: Latency = { n: 0, medianHours: null };

const EMPTY_RECORD: TrackRecord = {
  address: "",
  asSupplier: {
    bidsPlaced: 0,
    bidsRevealed: 0,
    bidsAbandoned: 0,
    awards: 0,
    engagementsCompleted: 0,
    milestonesDelivered: 0,
    milestonesRejected: 0,
    rejectionsDisputed: 0,
    engagementsAbandoned: 0,
  },
  asBuyer: {
    rfqsPosted: 0,
    rfqsAwarded: 0,
    rfqsClosedWithoutAward: 0,
    rfqsNobodyBidOn: 0,
    milestonesAcceptedOnTime: 0,
    milestonesLeftToAutoRelease: 0,
    receiptsConfirmed: 0,
    receiptsNeverConfirmed: 0,
    deliveryExtensionsGranted: 0,
    rejectionsDisputed: 0,
    rejectionsUnchallenged: 0,
    acceptedLatency: NO_LATENCY,
    autoReleasedLatency: NO_LATENCY,
  },
};

export type ClarificationEntry = {
  id: number;
  rfqId: number;
  parentId: number | null;
  author: string | null;
  role: "supplier" | "buyer";
  body: string;
  bodyHash: string;
  signature: string;
  ts: number;
};

export type DeploymentStats = {
  rfqs: {
    total: number;
    awarded: number;
    closedNoAward: number;
    budgetTotal: string;
    awardedValue: string;
  };
  bids: { total: number; revealed: number; abandoned: number; uniqueBidders: number };
  engagements: {
    total: number;
    active: number;
    completed: number;
    abandoned: number;
    disputed: number;
  };
  milestones: {
    total: number;
    accepted: number;
    rejected: number;
    automatic: number;
    /** Escrowed value of accepted milestones — the base a platform fee is charged on. */
    acceptedValue: string;
  };
  indexedBlock: number;
};

export type DirectoryEntry = {
  address: string;
  profile: {
    name: string;
    country: string;
    categories: string[];
    website: string;
    contact: string;
    about: string;
    signature: string;
    ts: number;
  } | null;
  record: TrackRecord;
};

/** What a supplier signs to publish a profile. Must match the agent's builder exactly. */
export function profileMessage(input: {
  address: string;
  name: string;
  country: string;
  categories: string;
  website: string;
  contact: string;
  about: string;
  ts: number;
}): string {
  return [
    "SealedRFQ supplier profile",
    `address:${input.address.toLowerCase()}`,
    `name:${input.name}`,
    `country:${input.country}`,
    `categories:${input.categories}`,
    `website:${input.website}`,
    `contact:${input.contact}`,
    `ts:${input.ts}`,
    "",
    input.about,
  ].join("\n");
}

export const agent = {
  /**
   * Unanswered question counts across a buyer's own tenders, keyed by RFQ id.
   *
   * One call for the whole board instead of opening each tender to look. Nothing is pushed to a
   * buyer anywhere in this project — a wallet address is not a contact method — so the least this
   * can do is tell them on arrival that somebody is waiting.
   */
  openQuestions: (address: string, rfqIds: number[]) =>
    get<{ unanswered: Record<string, number> }>(
      `/buyers/${address}/questions?rfqIds=${rfqIds.join(",")}`,
      { unanswered: {} },
    ),

  /** The public clarification thread for an RFQ. */
  clarifications: (rfqId: number) =>
    get<{ entries: ClarificationEntry[] }>(`/rfqs/${rfqId}/clarifications`, { entries: [] }),

  /** Post a question or an answer, authorised by the signature rather than by a session. */
  addClarification: async (
    rfqId: number,
    payload: {
      body: string;
      ts: number;
      signature: string;
      parentId?: number | null;
      anonymous?: boolean;
    },
  ): Promise<ClarificationEntry | { error: string }> => {
    if (agentConfigError) return { error: agentConfigError };
    try {
      const res = await fetch(`${BASE}/rfqs/${rfqId}/clarifications`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      });
      const json = (await res.json().catch(() => null)) as
        | (ClarificationEntry & { message?: string })
        | null;
      if (!res.ok) return { error: json?.message ?? `the agent refused that (${res.status})` };
      return json as ClarificationEntry;
    } catch (e) {
      return { error: e instanceof Error ? e.message : "could not reach the agent" };
    }
  },
  /** A counterparty's record. An unreachable agent yields zeroes, never an invented figure. */
  record: (address: string) =>
    get<TrackRecord>(`/reputation/${address}`, { ...EMPTY_RECORD, address }),
  /** Deployment totals for the operator view. Zeroes when unreachable, never invented figures. */
  stats: () =>
    get<DeploymentStats>("/stats", {
      rfqs: { total: 0, awarded: 0, closedNoAward: 0, budgetTotal: "0", awardedValue: "0" },
      bids: { total: 0, revealed: 0, abandoned: 0, uniqueBidders: 0 },
      engagements: { total: 0, active: 0, completed: 0, abandoned: 0, disputed: 0 },
      milestones: { total: 0, accepted: 0, rejected: 0, automatic: 0, acceptedValue: "0" },
      indexedBlock: 0,
    }),
  /**
   * The supplier directory: who the chain has seen bid, with what they say about themselves.
   *
   * An unreachable agent yields an empty list rather than an invented one — a directory that
   * silently shows nothing is recoverable; one that shows a plausible fiction is not.
   */
  suppliers: () =>
    get<{ suppliers: DirectoryEntry[] }>("/suppliers", { suppliers: [] }),
  supplier: (address: string) =>
    get<DirectoryEntry>(`/suppliers/${address}`, {
      address,
      profile: null,
      record: { ...EMPTY_RECORD, address },
    }),
  /** Publish your own profile. The signature is what makes it yours; nothing here is verified. */
  publishProfile: async (address: string, body: Record<string, unknown>) => {
    if (agentConfigError) return { error: agentConfigError };
    try {
      const res = await fetch(`${BASE}/suppliers/${address}/profile`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        try {
          return { error: (JSON.parse(text).message as string) ?? `agent returned ${res.status}` };
        } catch {
          return { error: `agent returned ${res.status}` };
        }
      }
      return (await res.json()) as DirectoryEntry;
    } catch (e) {
      return { error: e instanceof Error ? e.message : "agent unreachable" };
    }
  },
  /** Suppliers this buyer has completed work with, for inviting them again. */
  partners: (buyer: string) =>
    get<{ partners: { supplier: string; completed: number; lastRfqId: number }[] }>(
      `/reputation/${buyer}/partners`,
      { partners: [] },
    ),
  /** The indexed row, for the published metadata document the chain only stores a hash of. */
  rfq: (rfqId: number) => get<IndexedRfq>(`/rfqs/${rfqId}`, { rfq: null }),
  evaluation: (rfqId: number) => get<Evaluation>(`/rfqs/${rfqId}/evaluation`, { evaluated: false }),
  audit: (rfqId: number) =>
    get<AuditResult>(
      `/audit/${rfqId}`,
      { verified: false, reason: "agent unreachable" },
      (detail) => ({ state: "unanswered", verified: false, reason: detail }),
    ),
  health: () =>
    get<{ ok: boolean; indexedBlock: number }>("/health", { ok: false, indexedBlock: 0 }),
  /**
   * Ask the evaluator to score now. The scheduler does this on its own once the reveal window
   * closes; this is for anyone who does not want to wait for the next tick.
   */
  evaluate: (rfqId: number) => post<{ tx?: string }>(`/rfqs/${rfqId}/evaluate`),
};

export const AGENT_URL = BASE;

export type QualificationRecord =
  | { status: "recorded"; tx: string }
  | { status: "already-qualified" }
  | {
      status: "not-recorded";
      /**
       * Every one of these means the proof was accepted. `nullifier-used` is a decision about the
       * subject of the nullifier — now the organisation, so it means this company already holds
       * this tender's seat; the rest are about us.
       */
      reason:
        | "agent-unreachable"
        | "agent-not-configured"
        | "agent-error"
        | "registry-behind"
        | "below-quorum"
        | "nullifier-used";
      detail: string;
    };

/**
 * Ask the agent to record a qualification for a subject this app has just verified.
 *
 * The agent holds the qualifier key; this app never does. The bearer token is server-only (no
 * NEXT_PUBLIC_ prefix) and is sent here and nowhere else. The subject is in the request body so the
 * agent can derive the nullifier, and is deliberately not in any message this function returns or
 * logs — responses from the agent are mapped to fixed strings rather than echoed.
 *
 * `subjectKind` is required and has no default here, exactly as the agent's `qualifyBody` requires
 * it: a default is how two nullifier namespaces merge by accident, and this client is the one place
 * that could reintroduce one. An HTTP boundary silently drops a field it does not read, so the
 * agent refuses a body without it with 400 — which is the only thing that makes the kind a
 * contract rather than a hope. The caller says which kind it means; this function passes it
 * through unchanged.
 *
 * Never throws and never reads as a refusal: by the time this runs the proof has been accepted, so
 * every failure is "could not record", which is not "you are not qualified".
 */
export async function recordQualification(input: {
  subject: string;
  subjectKind: "credential" | "organisation";
  bidder: string;
  tenderId: number;
}): Promise<QualificationRecord> {
  const fail = (
    reason: Extract<QualificationRecord, { status: "not-recorded" }>["reason"],
    detail: string,
  ): QualificationRecord => ({ status: "not-recorded", reason, detail });

  if (agentConfigError) return fail("agent-not-configured", agentConfigError);
  const token = process.env.AGENT_API_TOKEN?.trim();
  if (!token) {
    return fail(
      "agent-not-configured",
      "AGENT_API_TOKEN is not set on this deployment, so it cannot ask the agent to record anything.",
    );
  }
  try {
    const res = await fetch(`${BASE}/qualifications`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      // `synthetic: false` is a claim about where the subject came from, and this is the only
      // caller that can truthfully make it: the subject comes out of a verified presentation.
      body: JSON.stringify({
        subject: input.subject,
        subjectKind: input.subjectKind,
        bidder: input.bidder,
        tenderId: input.tenderId,
        synthetic: false,
      }),
      cache: "no-store",
      // A real transaction is sent and waited on, so this is longer than the read path's budget.
      signal: AbortSignal.timeout(90_000),
    });
    const body = (await res.json().catch(() => null)) as {
      status?: string;
      tx?: string;
    } | null;

    if (res.ok) {
      if (body?.status === "recorded" && typeof body.tx === "string") {
        return { status: "recorded", tx: body.tx };
      }
      if (body?.status === "already-qualified") return { status: "already-qualified" };
      return fail("agent-error", "the agent answered, but not in a form this app understands");
    }
    if (res.status === 409 || body?.status === "nullifier-used") {
      // The subject of the nullifier is the organisation, so a spent one is this organisation's own
      // seat and not a statement about the credential. Said that way deliberately: the old sentence
      // ("another wallet has already used this credential") is now false twice over — the nullifier
      // is no longer derived from the credential, and the wallet that spent it belongs to the same
      // company as the one asking. The credential's own exhaustion is a different refusal, raised
      // by the binding in the verify route, and the two must not read alike.
      return fail(
        "nullifier-used",
        "your organisation already holds this tender's bidding seat, taken with another wallet",
      );
    }
    if (body?.status === "registry-behind") {
      return fail(
        "registry-behind",
        "the contract has no committee registered for the current reward period and fails closed. An operator needs to run scripts/concordium/update-committee.mjs.",
      );
    }
    if (body?.status === "below-quorum") {
      return fail("below-quorum", "the finality certificate did not carry enough stake");
    }
    if (res.status === 401) {
      return fail("agent-error", "the agent did not accept this app's token (AGENT_API_TOKEN)");
    }
    if (res.status === 404) {
      return fail(
        "agent-not-configured",
        "the agent URL is not pointing at the agent (404). Check NEXT_PUBLIC_AGENT_URL.",
      );
    }
    if (res.status === 503) {
      return fail(
        "agent-not-configured",
        "the agent has this endpoint disabled: AGENT_API_TOKEN is not set on the agent",
      );
    }
    return fail("agent-error", `the agent returned ${res.status}`);
  } catch {
    // Deliberately not the thrown message: nothing in this call should be able to carry the subject
    // into a log or a response, and a network error is not worth that risk.
    return fail("agent-unreachable", "the agent could not be reached");
  }
}
