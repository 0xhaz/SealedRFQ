/**
 * The pure half of the My agents surface: turning a verifier's answer into what is stored, and a
 * form into something the database will accept. No SDK, no database, so a test can drive all of it.
 */
import type { BadgeEvidence } from "@sealedrfq/concordium/verifyAgent";
import type { DelegationAction, DelegationInput, VerificationRecord } from "@sealedrfq/db/agents";
import { agentRegistration } from "./agentRegistration";

/**
 * The shape of `agent_profiles.key_binding` as this application writes it. The column is named for
 * the key binding but is a free jsonb object, and the individual checks have nowhere else to live:
 * without them the page could show a verdict and no reasons, which is the thing it must not do.
 */
export type StoredFinding = {
  /** Why, for `absent` and `unreachable`. */
  reason?: string;
  owner?: string;
  via?: string;
  claimedKey?: { namespace: string; keyType: string; publicKey: string };
  keyBinding?: { owner: string; status: string; proofScheme: string; lastUpdated: string };
  cardUrl?: string;
  checks?: { id: string; ok: boolean; label: string; detail?: string }[];
  network?: string;
};

/**
 * The four outcomes map one to one onto the four stored statuses. Nothing is collapsed: an outage
 * stays `unreachable` and is never stored as `failed`, because a stored `failed` is read later as a
 * finding about the agent when it was a finding about the network.
 */
export function evidenceToRecord(e: BadgeEvidence): VerificationRecord {
  const detail: StoredFinding = {
    network: e.network,
    ...(e.reason ? { reason: e.reason } : {}),
    ...(e.agent ? { owner: e.agent.owner } : {}),
    via: e.via,
    ...(e.claimedKey ? { claimedKey: e.claimedKey } : {}),
    ...(e.keyBinding ? { keyBinding: e.keyBinding } : {}),
    ...(e.cardUrl ? { cardUrl: e.cardUrl } : {}),
    checks: e.checks.map(({ id, ok, label, detail }) => ({ id, ok, label, detail })),
  };
  return {
    status: e.outcome,
    cardDigest: e.servedCardSha256 && /^[0-9a-f]{64}$/.test(e.servedCardSha256) ? e.servedCardSha256 : null,
    detail: detail as Record<string, unknown>,
  };
}

/** The jsonb column holds whatever was written to it; read it as a finding without trusting its shape. */
export const asFinding = (v: unknown): StoredFinding =>
  v && typeof v === "object" ? (v as StoredFinding) : {};

/** Whether a stored badge id is the platform's own evaluator rather than a supplier's agent. */
export function isPlatformAgent(concordiumAgentId: string | null): boolean {
  return (
    concordiumAgentId !== null &&
    agentRegistration !== null &&
    String(agentRegistration.agentId) === concordiumAgentId
  );
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseAgentForm(form: {
  get(k: string): FormDataEntryValue | null;
}): Parsed<{ name: string; endpoint: string | null; concordiumAgentId: string }> {
  const name = String(form.get("name") ?? "").trim();
  if (!name || name.length > 120) return { ok: false, error: "give the agent a name of up to 120 characters" };
  const endpoint = String(form.get("endpoint") ?? "").trim();
  if (endpoint && !/^https:\/\/[^\s]+$/.test(endpoint)) {
    return { ok: false, error: "the A2A endpoint must be an https URL" };
  }
  if (endpoint.length > 300) return { ok: false, error: "the A2A endpoint is too long" };
  const id = String(form.get("concordiumAgentId") ?? "").trim();
  // A CIS-8004 token id is a u64; the column is numeric(20,0), and BigInt() is what the verifier takes.
  if (!/^\d{1,20}$/.test(id) || BigInt(id) > 18446744073709551615n) {
    return { ok: false, error: "the Concordium agent id is a whole number (a u64)" };
  }
  return { ok: true, value: { name, endpoint: endpoint || null, concordiumAgentId: BigInt(id).toString() } };
}

const ACTIONS: readonly DelegationAction[] = [
  "read_tender",
  "draft_response",
  "ask_clarification",
  "submit_response",
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AMOUNT = /^\d{1,14}(\.\d{1,6})?$/;

/**
 * Every bound is required here as it is in the schema. Refusing in the form as well is for the
 * message: the database's CHECK failure names a constraint, and an administrator needs to be told
 * which field to fix. It is not a second gate, and nothing relies on it being the first.
 */
export function parseDelegationForm(form: {
  get(k: string): FormDataEntryValue | null;
  getAll(k: string): FormDataEntryValue[];
}): Parsed<DelegationInput> {
  const allowedActions = form
    .getAll("actions")
    .map(String)
    .filter((a): a is DelegationAction => (ACTIONS as readonly string[]).includes(a));
  if (allowedActions.length === 0) return { ok: false, error: "choose at least one action to allow" };

  const tenderScope = [
    ...new Set(
      String(form.get("tenders") ?? "")
        .split(/[\s,;]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (tenderScope.length === 0 || tenderScope.length > 100) {
    return { ok: false, error: "list between 1 and 100 request ids; there is no way to allow every tender" };
  }
  const bad = tenderScope.find((t) => !UUID.test(t));
  if (bad) return { ok: false, error: `"${bad.slice(0, 40)}" is not a request id` };

  const currency = String(form.get("currency") ?? "").trim().toUpperCase();
  if (!/^[A-Z]{3,10}$/.test(currency)) return { ok: false, error: "give the currency, such as USDC" };

  const maxAmount = String(form.get("maxAmount") ?? "").trim();
  const dailyLimit = String(form.get("dailyLimit") ?? "").trim();
  if (!AMOUNT.test(maxAmount) || Number(maxAmount) <= 0) {
    return { ok: false, error: "the per-action cap must be a positive amount" };
  }
  if (!AMOUNT.test(dailyLimit) || Number(dailyLimit) < Number(maxAmount)) {
    return { ok: false, error: "the daily limit must be a positive amount, at least the per-action cap" };
  }

  const expiresInDays = Number(form.get("expiresInDays"));
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
    return { ok: false, error: "a delegation lasts between 1 and 365 days" };
  }
  return { ok: true, value: { allowedActions, tenderScope, currency, maxAmount, dailyLimit, expiresInDays } };
}

/** How long ago, for a fact about a moment. Coarse on purpose: the exact time is in a title. */
export function ageLabel(iso: string, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** Past this a "verified" is history; the page says so rather than leaving the green to speak. */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
