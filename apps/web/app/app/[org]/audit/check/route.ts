import { NextResponse } from "next/server";
import { parseRfqNumber } from "@/lib/v2/auditEvidence";

/**
 * Sends the form's RFQ number to the public memo check.
 *
 * A route rather than a client component so the form works without script, and so the number is
 * validated before it is placed in a path.
 */
export function GET(req: Request) {
  const url = new URL(req.url);
  const n = parseRfqNumber(url.searchParams.get("rfq"));
  // Back to the index on a bad number; the public page is the destination, not a place for errors.
  const to = n === null ? url.pathname.replace(/\/check$/, "") : `/audit/${n}`;
  return NextResponse.redirect(new URL(to, url.origin), 303);
}
