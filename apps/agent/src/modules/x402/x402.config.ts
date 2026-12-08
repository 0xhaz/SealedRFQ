/**
 * Configuration for charging per evaluation over x402.
 *
 * x402 is the HTTP 402 handshake for machine payments: an unpaid request gets a 402 describing what
 * to pay, the caller signs a USDC authorisation, and the facilitator verifies and settles it. Circle
 * runs a facilitator that supports Arc on both networks, so this is USDC paid to a USDC-settled
 * service on a USDC-gas chain — no API keys, no accounts, no invoices.
 *
 * NOTHING IS METERED TODAY AND THIS STACK CANNOT BE SWITCHED ON. Read `resolveX402` below before
 * changing anything here; the short version is that the rail this file implements is the one the
 * architecture forbids, and the rail it requires does not exist yet.
 *
 * The original note read: "Scoring an RFQ costs real inference, so `POST /rfqs/:id/evaluate` is a
 * service worth metering." That is the inversion the gate audit found. ADR-019 is titled
 * "Concordium x402 only for opt-in tool commerce; **evaluator is not paywalled**", and §8.1 says
 * "No compulsory x402 fee on this path. The core evaluator runs as a platform procurement
 * function." The second half of the original note is still right and is now the whole of it: a
 * losing bidder audits the reasoning without anyone's permission, and a price on producing that
 * reasoning is a price on the audit by another route.
 */

/** Arc is the only place this can work: Circle's facilitator settles 5042 and 5042002, nothing local. */
const FACILITATORS: Record<number, string> = {
  5042: "https://gateway-api.circle.com",
  5042002: "https://gateway-api-testnet.circle.com",
};

export type X402Config = {
  price: string;
  payTo: string;
  /** CAIP-2, which is how x402 v2 names chains. */
  network: string;
  facilitatorUrl: string;
  description: string;
};

export class X402ConfigError extends Error {}

/**
 * Returns null, always, and refuses loudly if somebody asks for the Arc rail.
 *
 * THE FENCE, AND WHY IT IS A FENCE RATHER THAN A DELETION. Gate G6 says that if the Concordium x402
 * rail is not built, "clearly defer it and do **not** deploy a second Arc x402 stack." ADR-008,
 * ADR-014 and §8.5 say one rail, on Concordium, and that the legacy Circle route "must be turned off
 * for V2". What is implemented in this file is Circle Gateway on Arc — `gateway-api.circle.com`
 * keyed by Arc chain ids, `network: eip155:<chainId>` — with no Concordium facilitator, asset or
 * client anywhere. So the only x402 built is the one the gates forbid.
 *
 * It was previously one environment variable away from contradicting two ADRs at once: setting
 * `X402_ENABLED=true` would have put a Circle paywall on the evaluator. That variable now produces a
 * refusal at startup instead of a paywall, which is the behaviour the audit asked for — the stack is
 * fenced rather than deleted so the work survives for whoever builds the Concordium rail, and so
 * `GET /meta` can keep reporting honestly that metering is off.
 *
 * TURNING IT ON IS A CODE CHANGE AND NOT A CONFIGURATION CHANGE, deliberately. An operator who sets
 * a variable believes they are charging; an operator who edits this function has read why they
 * should not be.
 */
export function resolveX402(
  chainId: number,
  env: NodeJS.ProcessEnv = process.env,
): X402Config | null {
  if (env.X402_ENABLED !== "true") return null;

  /*
   * Asked for, and refused. Throwing rather than returning null keeps the existing contract — this
   * function has always refused to quietly serve a paid endpoint for free — and applies it to the
   * larger problem: an operator who sets this is asking for a rail the architecture rules out.
   */
  throw new X402ConfigError(
    "X402_ENABLED is set, and this build will not raise an x402 paywall. What is implemented here " +
      "is Circle Gateway on Arc, and gate G6 says that where the Concordium rail is not built it " +
      "must be deferred rather than replaced by a second Arc stack (ADR-008, ADR-014, §8.5). The " +
      "route it used to meter was the evaluator, which ADR-019 says must never be paywalled: a " +
      "bidder has to be able to learn why they lost without anyone's permission, and charging to " +
      "produce that reasoning is a charge on the audit by another name. Unset X402_ENABLED. " +
      "Metering belongs to opt-in tool commerce on Concordium, and that rail does not exist yet.",
  );
}

/**
 * The Arc/Circle resolution, kept intact and unreachable, for whoever builds the Concordium rail.
 *
 * NOT DEAD CODE BY ACCIDENT — it is the record of what a working facilitator configuration looked
 * like, and its tests still run against it. `resolveX402` above is the only caller the service has,
 * and it refuses before reaching here.
 */
export function resolveArcX402(
  chainId: number,
  env: NodeJS.ProcessEnv = process.env,
): X402Config | null {
  if (env.X402_ENABLED !== "true") return null;

  const facilitatorUrl = env.X402_FACILITATOR_URL ?? FACILITATORS[chainId];
  if (!facilitatorUrl) {
    throw new X402ConfigError(
      `X402_ENABLED is set but chain ${chainId} has no Circle facilitator. x402 settles on Arc (5042 or 5042002); on a local chain leave it unset, or point X402_FACILITATOR_URL at your own.`,
    );
  }

  const payTo = env.X402_PAY_TO;
  if (!payTo) {
    throw new X402ConfigError(
      "X402_ENABLED is set but X402_PAY_TO is not: payments would have nowhere to go.",
    );
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(payTo)) {
    throw new X402ConfigError(`X402_PAY_TO is not an address: ${payTo}`);
  }

  // The SDK takes dollars as a string, with or without the sign. Anything else would be read as a
  // price of zero and give the service away, so it is rejected here instead.
  const price = env.X402_PRICE ?? "$0.05";
  if (!/^\$?\d+(\.\d+)?$/.test(price)) {
    throw new X402ConfigError(`X402_PRICE must look like "$0.05", got: ${price}`);
  }

  return {
    price,
    payTo,
    network: `eip155:${chainId}`,
    facilitatorUrl,
    description:
      "Sealed-bid evaluation: scores revealed bids against the published rubric and anchors a signed decision memo on Arc.",
  };
}
