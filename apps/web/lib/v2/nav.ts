/**
 * The workspace's destinations, as data.
 *
 * Kept apart from the component so a test can walk it: a sidebar entry whose route does not exist
 * is a dead end a person finds by clicking, and the point of listing them here is that the suite
 * finds it first. `app` is the route as it lives under `app/`, with `[org]` standing for the
 * organization segment.
 */
export type NavItem = {
  label: string;
  /** Path template; `[org]` is replaced by `Tenant.orgSegment`. */
  href: string;
  /** Shown only to `org:admin`, so a member is not offered doors that will refuse them. */
  adminOnly?: boolean;
  /** Leaves the workspace. Still opens in place: the evidence page is part of the same site. */
  external?: boolean;
};

export type NavGroup = { heading: string; items: NavItem[] };

/**
 * The exact string Clerk reports for an administrator. `has({ role })` compares against the full
 * key including the `org:` prefix; a made-up slug returns false for everyone and the entry would
 * silently render for nobody.
 */
export const ADMIN_ROLE = "org:admin";

export const NAV: NavGroup[] = [
  {
    heading: "Sourcing",
    items: [
      { label: "Inbox", href: "/app/[org]/inbox" },
      { label: "New request", href: "/app/[org]/requests/new" },
      { label: "Directory", href: "/app/[org]/directory" },
    ],
  },
  {
    heading: "Organisation",
    items: [
      { label: "Company profile", href: "/app/[org]/profile" },
      { label: "Members & roles", href: "/app/[org]/settings/members", adminOnly: true },
      { label: "Wallets & signers", href: "/app/[org]/settings/wallets", adminOnly: true },
    ],
  },
  { heading: "Agents", items: [{ label: "My agents", href: "/app/[org]/agents" }] },
  {
    heading: "Evidence",
    items: [
      { label: "Audit", href: "/app/[org]/audit" },
      { label: "Both chains", href: "/evidence", external: true },
    ],
  },
];

export const hrefFor = (item: NavItem, orgSegment: string) =>
  item.href.replace("[org]", encodeURIComponent(orgSegment));

/**
 * Whether `pathname` is on this item. Prefix match so `/requests/new` still lights "New request"
 * and a request detail page lights nothing it should not: `/requests/[id]` belongs to the inbox,
 * which the caller handles by passing the inbox-owned prefixes.
 */
export function isActive(item: NavItem, orgSegment: string, pathname: string): boolean {
  const href = hrefFor(item, orgSegment);
  if (pathname === href || pathname.startsWith(`${href}/`)) return true;
  // A request is reached from the inbox, so its page keeps the inbox lit rather than lighting nothing.
  return (
    item.href === "/app/[org]/inbox" &&
    pathname.startsWith(`/app/${encodeURIComponent(orgSegment)}/requests/`) &&
    !pathname.startsWith(`/app/${encodeURIComponent(orgSegment)}/requests/new`)
  );
}

export const visibleGroups = (isAdmin: boolean): NavGroup[] =>
  NAV.map((g) => ({ ...g, items: g.items.filter((i) => isAdmin || !i.adminOnly) })).filter(
    (g) => g.items.length > 0,
  );
