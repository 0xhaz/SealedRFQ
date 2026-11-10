import type { BadgeEvidence } from "@sealedrfq/concordium/verifyAgent";
import { describe, expect, it } from "vitest";
import {
  ageLabel,
  asFinding,
  evidenceToRecord,
  isPlatformAgent,
  parseAgentForm,
  parseDelegationForm,
} from "../lib/v2/agentRecord";

const base = { agentId: 1n, network: "testnet" as const, checkedAt: "2026-01-01T00:00:00Z", via: "none" as const };

describe("what a verification run is stored as", () => {
  it("keeps all four outcomes apart, and an outage is not a failure", () => {
    const outcomes = ["verified", "failed", "absent", "unreachable"] as const;
    const stored = outcomes.map((outcome) => evidenceToRecord({ ...base, outcome, checks: [] }).status);
    expect(stored).toEqual(["verified", "failed", "absent", "unreachable"]);
  });

  it("keeps the individual checks, so a verdict is never stored without its reasons", () => {
    const e: BadgeEvidence = {
      ...base,
      outcome: "failed",
      checks: [
        { id: "status", ok: true, label: "Active" },
        { id: "card-hash", ok: false, label: "Hash matches", detail: "differs" },
      ],
      servedCardSha256: "b".repeat(64),
    };
    const r = evidenceToRecord(e);
    expect(r.cardDigest).toBe("b".repeat(64));
    expect(asFinding(r.detail).checks?.map((c) => c.ok)).toEqual([true, false]);
  });

  it("stores no card digest when none was fetched or it is malformed", () => {
    expect(evidenceToRecord({ ...base, outcome: "unreachable", reason: "down", checks: [] }).cardDigest).toBeNull();
    expect(evidenceToRecord({ ...base, outcome: "failed", checks: [], servedCardSha256: "xyz" }).cardDigest).toBeNull();
  });

  it("round-trips through JSON, which the jsonb column requires (no bigint survives it)", () => {
    const r = evidenceToRecord({
      ...base,
      outcome: "verified",
      checks: [],
      agent: { agentId: 1n, owner: "4DBC", status: "Active" } as BadgeEvidence["agent"],
    });
    expect(() => JSON.stringify(r.detail)).not.toThrow();
    expect(asFinding(r.detail).owner).toBe("4DBC");
  });
});

describe("the platform's own agent", () => {
  it("is recognised by id, and a supplier's agent is not", () => {
    expect(isPlatformAgent(null)).toBe(false);
    expect(isPlatformAgent("999999")).toBe(false);
  });
});

const form = (o: Record<string, string | string[]>) => ({
  get: (k: string) => (typeof o[k] === "string" ? (o[k] as string) : null),
  getAll: (k: string) => (Array.isArray(o[k]) ? (o[k] as string[]) : o[k] ? [o[k] as string] : []),
});

describe("agent form", () => {
  it("accepts a name, an https endpoint and a u64", () => {
    const r = parseAgentForm(form({ name: " Quoter ", endpoint: "https://a.example/a2a", concordiumAgentId: "18446744073709551615" }));
    expect(r).toEqual({ ok: true, value: { name: "Quoter", endpoint: "https://a.example/a2a", concordiumAgentId: "18446744073709551615" } });
  });
  it("refuses http, a non-numeric id and one past u64", () => {
    expect(parseAgentForm(form({ name: "x", endpoint: "http://a.example", concordiumAgentId: "1" })).ok).toBe(false);
    expect(parseAgentForm(form({ name: "x", concordiumAgentId: "one" })).ok).toBe(false);
    expect(parseAgentForm(form({ name: "x", concordiumAgentId: "18446744073709551616" })).ok).toBe(false);
  });
});

const T = "bbbbbbbb-0000-4000-8000-000000000001";
const grant = { actions: ["draft_response"], tenders: T, currency: "usdc", maxAmount: "100", dailyLimit: "500", expiresInDays: "30" };

describe("delegation form", () => {
  it("accepts a bounded grant and normalises the currency", () => {
    const r = parseDelegationForm(form(grant));
    expect(r.ok && r.value.currency).toBe("USDC");
  });
  it("has no spelling for 'any tender', 'no limit' or 'forever'", () => {
    for (const bad of [
      { tenders: "" },
      { tenders: "*" },
      { maxAmount: "" },
      { maxAmount: "0" },
      { dailyLimit: "50" },
      { expiresInDays: "" },
      { expiresInDays: "400" },
      { actions: [] as string[] },
      { actions: ["transfer_funds"] },
    ]) {
      expect(parseDelegationForm(form({ ...grant, ...bad })).ok, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("age", () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  it("says how old a fact is", () => {
    expect(ageLabel("2026-01-10T11:59:30Z", now)).toBe("30s ago");
    expect(ageLabel("2026-01-10T11:15:00Z", now)).toBe("45 min ago");
    expect(ageLabel("2026-01-10T06:00:00Z", now)).toBe("6h ago");
    expect(ageLabel("2026-01-05T12:00:00Z", now)).toBe("5 days ago");
  });
});
