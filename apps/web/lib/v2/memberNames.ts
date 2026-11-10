import { clerkClient } from "@clerk/nextjs/server";

/**
 * Display names for Clerk user ids, for labelling who nominated a signer.
 *
 * Asked of Clerk, not read from the Postgres projection: that is fed by a webhook, can lag, and
 * holds no names. A failure falls back to the id rather than failing the page, because a missing
 * label should not hide who is allowed to sign.
 */
export async function namesFor(clerkUserIds: (string | null)[]): Promise<Map<string, string>> {
  const ids = [...new Set(clerkUserIds.filter((x): x is string => !!x))];
  const out = new Map<string, string>(ids.map((id) => [id, id]));
  if (ids.length === 0) return out;
  try {
    const client = await clerkClient();
    const { data } = await client.users.getUserList({ userId: ids, limit: 100 });
    for (const u of data) {
      const name = [u.firstName, u.lastName].filter(Boolean).join(" ");
      out.set(u.id, name || u.primaryEmailAddress?.emailAddress || u.id);
    }
  } catch {
    // Keep the ids.
  }
  return out;
}
