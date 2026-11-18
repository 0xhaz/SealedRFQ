/**
 * Bearer-token guard for the endpoints that spend a key or cost real work.
 *
 * `POST /rfqs/:id/award` makes this service broadcast a transaction signed by the AWARDER key, and
 * `POST /reindex` can be used to burn the RPC budget. On localhost that is harmless; behind a public
 * URL it means a stranger can pick the moment an award is sent and spend that key's USDC on gas.
 * The on-chain policy still stops them awarding anything the evaluator did not recommend, so this
 * is not a path to the escrow — but choosing *when* a buyer's award lands is not theirs to choose.
 *
 * These endpoints are therefore disabled unless a token is configured, rather than open unless one
 * is: failing closed means forgetting to set the token cannot quietly leave them exposed.
 *
 * `POST /qualifications` IS BEHIND THIS GATE TOO, AND IT IS THE ONE THE WEB APP CALLS. This comment
 * used to say nothing in the repository called these endpoints, which was true when only award and
 * reindex were gated and is not true now: `recordQualification` in `apps/web/lib/agent.ts` posts to
 * `/qualifications` with `AGENT_API_TOKEN`, so the web app's whole qualification flow stops the day
 * the token is unset — the endpoint answers 503 and the app reports it as "the agent has this
 * endpoint disabled". Worth knowing before treating a 503 here as harmless.
 *
 * AND WORTH KNOWING WHAT THE TOKEN IS BEING ASKED TO STAND IN FOR. On `/qualifications` the body
 * names both `subject` and `subjectKind` and the agent takes the caller's word for both; the token
 * is the only thing between a caller and a nullifier of their choosing. That is why
 * `qualify-body.ts` closes the `"credential"` namespace unless an environment variable reopens it:
 * one bearer token should not also be the only thing standing in front of a seat space nothing in
 * production writes.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";

export type TokenCheck = "ok" | "not-configured" | "missing" | "bad";

/**
 * Compared over a SHA-256 of each side: timingSafeEqual throws on a length mismatch, which would
 * otherwise leak the token's length through the difference between a 500 and a 401.
 */
export function checkToken(header: string | undefined, expected: string | undefined): TokenCheck {
  if (!expected) return "not-configured";
  const presented = header?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!presented) return "missing";
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b) ? "ok" : "bad";
}

@Injectable()
export class TokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, string | undefined> }>();
    const result = checkToken(req.headers.authorization, process.env.AGENT_API_TOKEN);

    if (result === "ok") return true;
    if (result === "not-configured") {
      throw new ServiceUnavailableException(
        "This endpoint is disabled: set AGENT_API_TOKEN on the service to enable it.",
      );
    }
    // Deliberately the same answer for a missing and a wrong token.
    throw new UnauthorizedException("A valid bearer token is required for this endpoint.");
  }
}
