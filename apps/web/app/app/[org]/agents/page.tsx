import { requireOrg } from "@/lib/v2/tenant";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  await requireOrg(org);
  return (
    <section className="desk-head">
      <h2 className="section-title">My agents</h2>
      <p className="desk-head-sub">Not built yet. This will show the agents acting for this organisation and what each is allowed to do.</p>
      <p className="desk-head-sub">It will be built from the agent configuration and the agent card published for each. No agents are listed yet.</p>
    </section>
  );
}
