import { milestoneGross, readDelivery } from "@/lib/v2/delivery";
import { requireOrg } from "@/lib/v2/tenant";
import { buildInvoice, invoiceNumber, renderInvoice } from "@sealedrfq/shared";
import type { NextRequest } from "next/server";

/**
 * The commercial invoice for one milestone, as text.
 *
 * WHY THIS EXISTS. `packages/shared/src/invoice.ts` has built and rendered invoices since the
 * escrow landed, with its own tests, and nothing in the application ever called it: the landing
 * page names the invoice among the documents this system produces and there was no surface that
 * produced one. A supplier who had delivered could see the money move and could not get the
 * document their own accounts department needs.
 *
 * GENERATED, NEVER TYPED, which is the whole argument of the module behind it: every figure on an
 * invoice here is already fixed on chain before it is drawn up — the award price by `award`, the
 * milestone split and the retention rate by `startEngagement`, both parties by the adapter. Asking
 * anyone to re-enter them is an invitation to produce a document the escrow contradicts. So this
 * restates what the contract already says and asserts nothing new.
 *
 * TEXT AND NOT A PDF, for the reason `renderInvoice` gives: the bytes are what a counterparty
 * checks against a hash, and bytes that survive being emailed do that better than a rendering that
 * differs between viewers.
 *
 * THE GATE IS THE DELIVERY PAGE'S, deliberately and not by coincidence. `requireOrg` resolves the
 * workspace and `readDelivery` applies the same participation check the page applies, so this
 * route can disclose exactly what the page beside it already does and no more. Nothing here is a
 * new disclosure: the award price, both parties and the milestone schedule are public views on the
 * registry, so a participant reading this learns nothing the chain does not publish.
 *
 * WHAT IT CANNOT DO, stated rather than papered over.
 *
 *   * **It can only invoice a milestone whose delivery the chain can date.** `issuedAt` is passed
 *     in rather than read from a clock so that the same milestone always renders the same
 *     document — an invoice that changed every time it was fetched could not be checked against
 *     anything. The adapter keeps one `submittedAt`, for the milestone currently open, and keeps
 *     no history, so the submission date of an *earlier* milestone is not in contract state. It is
 *     recoverable from `JobSubmitted` logs; until something reads those, this refuses rather than
 *     invents a date, because a plausible wrong date on an invoice is worse than no invoice.
 *
 *     A COMPLETED ENGAGEMENT STILL HAS ONE, worth saying because the obvious reading is that
 *     it would not. `_fundCurrent` zeroes `submittedAt` when it opens the next milestone, but
 *     final acceptance never calls it — `_advance` settles and returns — so a finished
 *     engagement keeps its last submission's timestamp and `currentMilestone` stays on the
 *     last index. The final milestone of a completed contract is therefore invoiceable, which
 *     is the one every reader will look for. `retentionHeld` is zeroed there and
 *     `currentRetention` is not, which is the second reason this bills from the latter.
 *   * **The parties are wallets.** `orgWallet.ts` refuses the wallet-to-company reverse lookup, so
 *     the adapter's addresses are the only identifiers available here. A real invoice carries a
 *     registered address and this one does not.
 *   * **It is not a tax invoice.** No tax registration, no VAT or GST treatment, no jurisdiction —
 *     nothing in the tender establishes any of them, and `invoice.ts` says so on the document
 *     itself.
 */
export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ org: string; id: string; milestone: string }> },
) {
  const { org, id, milestone } = await params;
  // Not wrapped: `requireOrg` signals "sign in" and "wrong organisation" by throwing Next's
  // redirect, and catching that would turn a working redirect into a failure.
  const { userId, orgId } = await requireOrg(org);

  const read = await readDelivery(userId, orgId, id);
  if (!read.ok) return text(read.say, 409);
  const d = read.delivery;

  // 1-based on the way in, because that is how the contract's own job descriptions, the delivery
  // page and both parties count them. Everything below this line is the zero-based index.
  const n = Number(milestone);
  if (!Number.isInteger(n) || n < 1 || n > d.milestoneCount) {
    return text(`There is no milestone ${milestone} on this engagement.`, 404);
  }
  const i = n - 1;

  if (d.submittedAt === 0 || i !== d.currentMilestone) {
    return text(
      [
        `No invoice can be issued for milestone ${n} of ${d.milestoneCount}.`,
        "",
        i > d.currentMilestone || (i === d.currentMilestone && d.submittedAt === 0)
          ? "It has not been delivered yet, so there is nothing to invoice for."
          : "It was accepted earlier, and the contract keeps only the open milestone's delivery " +
            "date. Dating this invoice would mean inventing that date, which is worse than not " +
            "issuing it.",
      ].join("\n"),
      409,
    );
  }

  const gross = milestoneGross(d.price, d.milestoneBps, i);
  const invoice = buildInvoice({
    rfqId: Number(d.rfqId),
    milestone: n,
    milestoneCount: d.milestoneCount,
    // The adapter's own addresses, which is what every control on the delivery page is checked
    // against, so the invoice names the same parties the escrow does.
    seller: { address: d.supplier },
    buyer: { address: d.buyer },
    awardPrice: d.price.toString(),
    milestoneGross: gross.toString(),
    // What is actually withheld from THIS milestone, which the adapter tracks apart from the
    // running total precisely because retention on a milestone nobody delivered is not earned.
    retentionHeld: d.currentRetention.toString(),
    issuedAt: new Date(d.submittedAt * 1000).toISOString().slice(0, 10),
    reference: id,
  });

  return new Response(renderInvoice(invoice), {
    status: 200,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      // Named for the milestone rather than the moment, so re-fetching overwrites the same file
      // instead of littering a downloads folder with copies of one document.
      "content-disposition": `inline; filename="${invoiceNumber(Number(d.rfqId), n)}.txt"`,
    },
  });
}

function text(body: string, status: number) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
