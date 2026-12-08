import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { X402ConfigError, resolveArcX402, resolveX402 } from "../src/modules/x402/x402.config.js";

/**
 * x402, and the gate it was on the wrong side of.
 *
 * WHAT CHANGED AND WHY THE OLD TESTS NOW POINT SOMEWHERE ELSE. The gate audit found that "the only
 * x402 built is the one G6 forbids": every line of it is Circle Gateway on Arc, while ADR-008,
 * ADR-014 and §8.5 call for one rail on Concordium and say the legacy Circle route "must be turned
 * off for V2". Worse, the paywall was applied to `POST /rfqs/:id/evaluate` — and ADR-019 is titled
 * "Concordium x402 only for opt-in tool commerce; **evaluator is not paywalled**".
 *
 * So `resolveX402` is now a fence that refuses, and the Arc resolution it used to perform lives on
 * as `resolveArcX402`, intact and unreachable, for whoever builds the Concordium rail. The cases
 * below that describe facilitators and prices still describe that function, because they are a
 * correct record of a correct implementation — of a rail this deployment will not raise.
 */

const PAY_TO = "0x90aD2B03aD46Ef7E413261FCdc5D82f9870Ca91F";
const on = (extra: Record<string, string> = {}) =>
  ({ X402_ENABLED: "true", X402_PAY_TO: PAY_TO, ...extra }) as NodeJS.ProcessEnv;

describe("x402 config", () => {
  it("is off unless asked for, so the demo scripts keep working", () => {
    expect(resolveX402(5042002, {} as NodeJS.ProcessEnv)).toBeNull();
    // Anything other than the exact opt-in leaves it off rather than guessing.
    expect(resolveX402(5042002, { X402_ENABLED: "1" } as NodeJS.ProcessEnv)).toBeNull();
  });

  it("names the chain in CAIP-2 and picks the matching Circle facilitator", () => {
    expect(resolveArcX402(5042002, on())).toMatchObject({
      network: "eip155:5042002",
      facilitatorUrl: "https://gateway-api-testnet.circle.com",
    });
    expect(resolveArcX402(5042, on())).toMatchObject({
      network: "eip155:5042",
      facilitatorUrl: "https://gateway-api.circle.com",
    });
  });

  it("refuses to start on a chain Circle cannot settle, rather than serving for free", () => {
    // The local chain is the realistic case: 31337 has no facilitator.
    expect(() => resolveArcX402(31337, on())).toThrow(X402ConfigError);
    expect(() => resolveArcX402(31337, on())).toThrow(/no Circle facilitator/);
  });

  it("still allows a self-hosted facilitator on an unlisted chain", () => {
    expect(
      resolveArcX402(31337, on({ X402_FACILITATOR_URL: "http://127.0.0.1:4021" })),
    ).toMatchObject({ facilitatorUrl: "http://127.0.0.1:4021", network: "eip155:31337" });
  });

  it("refuses to charge with nowhere to pay", () => {
    expect(() => resolveArcX402(5042, { X402_ENABLED: "true" } as NodeJS.ProcessEnv)).toThrow(
      /X402_PAY_TO/,
    );
    expect(() => resolveArcX402(5042, on({ X402_PAY_TO: "not-an-address" }))).toThrow(
      /not an address/,
    );
  });

  it("rejects a price it would otherwise read as zero", () => {
    // "5c" or "0.05 USDC" parsing to nothing would give the service away silently.
    expect(() => resolveArcX402(5042, on({ X402_PRICE: "5c" }))).toThrow(/X402_PRICE/);
    expect(() => resolveArcX402(5042, on({ X402_PRICE: "0.05 USDC" }))).toThrow(/X402_PRICE/);
    expect(resolveArcX402(5042, on({ X402_PRICE: "$0.25" }))?.price).toBe("$0.25");
    expect(resolveArcX402(5042, on({ X402_PRICE: "0.25" }))?.price).toBe("0.25");
  });

  it("defaults to a price rather than to free", () => {
    expect(resolveArcX402(5042, on())?.price).toBe("$0.05");
  });

  /**
   * THE FENCE, WHICH IS THE WHOLE POINT OF THIS CHANGE.
   *
   * Before it, `X402_ENABLED=true` was one environment variable away from contradicting two ADRs at
   * once: it raised a Circle-on-Arc paywall, and it raised it over the evaluator. Setting it is now
   * a refusal at startup, and the refusal names what to read rather than saying "disabled".
   */
  it("refuses to raise an Arc paywall however it is configured", () => {
    expect(() => resolveX402(5042002, on())).toThrow(X402ConfigError);
    // Not a generic refusal: it has to say which rail and which gate, or the next person just sets
    // a different variable.
    expect(() => resolveX402(5042002, on())).toThrow(/G6/);
    expect(() => resolveX402(5042002, on())).toThrow(/ADR-019/);
    // And a self-hosted facilitator does not get round it either.
    expect(() => resolveX402(31337, on({ X402_FACILITATOR_URL: "http://127.0.0.1:4021" }))).toThrow(
      X402ConfigError,
    );
  });

  it("is still silent when nobody asked, so nothing new refuses to boot", () => {
    // The fence must not turn a working default deployment into a crash. Unset stays null.
    expect(resolveX402(5042002, {} as NodeJS.ProcessEnv)).toBeNull();
    expect(resolveX402(5042, { X402_ENABLED: "false" } as NodeJS.ProcessEnv)).toBeNull();
  });
});

describe("the evaluator is not paywalled", () => {
  /**
   * ADR-019 BY ITS TITLE: "Concordium x402 only for opt-in tool commerce; evaluator is not
   * paywalled". §8.1: "No compulsory x402 fee on this path. The core evaluator runs as a platform
   * procurement function."
   *
   * A SOURCE TRIPWIRE, because the alternative is booting Nest and inspecting its middleware
   * registry — and what needs pinning is a one-line decision somebody could reverse in a minute
   * without noticing it reverses an ADR. The reasoning is the project's own: a losing bidder must
   * be able to learn why they lost without permission, and charging to *produce* that reasoning is
   * a charge on the audit by another route.
   */
  const main = readFileSync(join(__dirname, "..", "src", "main.ts"), "utf8");

  it("applies the paywall to no route at all", () => {
    // The wiring, not the prose: `main.ts` names the route in the comment that explains why it is
    // NOT metered, so banning the string would fail on the explanation itself.
    expect(main).not.toMatch(/forRoutes\(/);
    expect(main).not.toMatch(/\.apply\(X402Middleware\)/);
  });

  it("says why, where the next reader will look", () => {
    const prose = main.replace(/\n\s*\*\s?/g, " ");
    expect(prose).toMatch(/ADR-019/);
    expect(prose).toMatch(/evaluator is not paywalled/i);
  });
});
