import { requireOrgAdmin } from "@/lib/v2/tenant";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  await requireOrgAdmin(org);
  return (
    <section className="desk-head">
      <h2 className="section-title">Members & roles</h2>
      <p className="desk-head-sub">Not built yet. This will let an administrator see who belongs to the organisation and change their roles.</p>
      <p className="desk-head-sub">It will be built from Clerk's membership and role data. Until then, manage members in Clerk.</p>
    </section>
  );
}
