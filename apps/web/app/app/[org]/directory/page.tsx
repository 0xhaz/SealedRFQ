import { requireOrg } from "@/lib/v2/tenant";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  await requireOrg(org);
  return (
    <section className="desk-head">
      <h2 className="section-title">Directory</h2>
      <p className="desk-head-sub">Not built yet. This will list the suppliers and buyers you can invite to a request.</p>
      <p className="desk-head-sub">It will be built from organisation profiles and their qualification records. Nothing is listed here yet.</p>
    </section>
  );
}
