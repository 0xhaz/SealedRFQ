import { AppFrame } from "@/components/workspace/AppFrame";
import { ADMIN_ROLE, visibleGroups } from "@/lib/v2/nav";
import { requireOrg } from "@/lib/v2/tenant";
import { auth } from "@clerk/nextjs/server";

/**
 * Every page under `/app/[org]` is scoped by this one call. The invariant lives here rather than
 * in each page because a page that forgot it would still render.
 */
export default async function OrgLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ org: string }>;
}) {
  const { org } = await params;
  const { orgSegment } = await requireOrg(org);
  // Asked of Clerk rather than read off `Tenant.role`, which has had its `org:` prefix stripped. The
  // sidebar only hides a door; the page behind it must still refuse a member on its own.
  const { has } = await auth();
  return (
    <AppFrame groups={visibleGroups(has({ role: ADMIN_ROLE }))} orgSegment={orgSegment}>
      {children}
    </AppFrame>
  );
}
