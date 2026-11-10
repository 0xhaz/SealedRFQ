import { requireOrg } from "@/lib/v2/tenant";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  await requireOrg(org);
  return (
    <section className="desk-head">
      <h2 className="section-title">Company profile</h2>
      <p className="desk-head-sub">Not built yet. This will hold your organisation's public details: name, country, and the registrations others can check.</p>
      <p className="desk-head-sub">It will be built from the organisation record, and is separate from your personal account, which lives under the account menu.</p>
    </section>
  );
}
