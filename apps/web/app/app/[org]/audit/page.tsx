import { requireOrg } from "@/lib/v2/tenant";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  await requireOrg(org);
  return (
    <section className="desk-head">
      <h2 className="section-title">Audit</h2>
      <p className="desk-head-sub">Not built yet. This will show the decisions made for this organisation and the evidence behind each.</p>
      <p className="desk-head-sub">It will be built from the same records the public audit page re-checks. The public page is at /audit/[id].</p>
    </section>
  );
}
