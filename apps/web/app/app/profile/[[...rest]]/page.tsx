import { UserProfile } from "@clerk/nextjs";
import Link from "next/link";

/*
 * The person's account: name, email, password, sessions. Not the company's profile, which is
 * `/app/[org]/profile`. A person belongs to many organisations and an organisation outlives any
 * one person, so the two are separate identity layers and this page deliberately holds nothing
 * about an organisation.
 *
 * Sits outside `[org]` for that reason, and is a catch-all because Clerk's path routing owns the
 * sub-paths of its own tabs (`/app/profile/security`). A static segment outranks `[org]`, so an
 * organisation whose slug is literally "profile" would be unreachable by slug.
 */
export default function AccountProfile() {
  return (
    <div className="shell">
      <p style={{ marginBottom: 16 }}>
        <Link className="chip" href="/app">
          ← Back to workspace
        </Link>
      </p>
      <UserProfile path="/app/profile" routing="path" />
    </div>
  );
}
