import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

process.env.NEXT_PUBLIC_AGENT_URL = "https://agent.example.com";

// biome-ignore lint/suspicious/noExplicitAny: imported after the env above is in place
let agent: any;

beforeAll(async () => {
  ({ agent } = await import("../lib/agent"));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const answers = (body: unknown, status = 200) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );

const throws = (e: Error) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw e;
    }),
  );

/**
 * Telling an unanswered question from a negative answer.
 *
 * WHY THIS SUITE EXISTS. The indexer behind the audit page spent two months pointed at another
 * chain's registry. Every tender on the chain the site actually runs on came back with nothing, so
 * the page announced "NOTHING ANCHORED YET" over awards that had been anchored, scored, paid and
 * closed. No test failed and no page errored, because the one sentence the page had covered both
 * "the agent looked and found no anchor" and "we never got an answer".
 *
 * `none` is a finding and must keep arriving as one. Everything else — a dead socket, a timeout, a
 * 500, a misconfigured URL — is this app admitting it cannot make the claim, and the page says so
 * in its own words rather than in the agent's.
 */
describe("an audit read that never got an answer", () => {
  it("passes through a real finding of nothing anchored", async () => {
    answers({ state: "none", verified: false, reason: "No decision has been anchored yet." });
    const r = await agent.audit(11);
    expect(r.state).toBe("none");
  });

  it("passes through a verified decision untouched", async () => {
    answers({ state: "verified", verified: true, anchoredHash: "0xabc" });
    const r = await agent.audit(10);
    expect(r.state).toBe("verified");
    expect(r.verified).toBe(true);
  });

  it("reports an unreachable agent as unanswered, never as nothing anchored", async () => {
    throws(new TypeError("fetch failed"));
    const r = await agent.audit(10);
    expect(r.state).toBe("unanswered");
    expect(r.verified).toBe(false);
    expect(r.reason).toMatch(/could not be reached/i);
  });

  it("names a timeout as a timeout, since waiting is the right next step", async () => {
    const e = new Error("timed out");
    e.name = "TimeoutError";
    throws(e);
    expect((await agent.audit(10)).reason).toMatch(/four seconds/i);
  });

  it("names the status when the agent answers but not with a result", async () => {
    // A 500 is the agent's fault and not a tender with no decision, and the two need different
    // sentences: one says look at the service, the other says wait for the reveal window.
    answers({ error: "boom" }, 500);
    const r = await agent.audit(10);
    expect(r.state).toBe("unanswered");
    expect(r.reason).toMatch(/500/);
  });

  it("leaves the quiet reads quiet, so a missing memo does not become an error page", async () => {
    // The distinction is opt-in on purpose. Most of what the agent adds is a nicety; only the
    // audit page's claim is worthless without knowing whether the question was answered.
    throws(new TypeError("fetch failed"));
    expect(await agent.health()).toEqual({ ok: false, indexedBlock: 0 });
  });
});
