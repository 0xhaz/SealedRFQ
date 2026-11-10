import { requireOrgAdmin } from "@/lib/v2/tenant";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  await requireOrgAdmin(org);
  return (
    <section className="desk-head">
      <h2 className="section-title">Wallets & signers</h2>
      <p className="desk-head-sub">Not built yet. This will let an administrator register the wallets and signers that may act for the organisation.</p>
      <p className="desk-head-sub">It will be built from the wallet records bound to the organisation. Nothing is registered through this page yet.</p>
    </section>
  );
}
