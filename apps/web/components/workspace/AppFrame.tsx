"use client";

import { UserButton } from "@clerk/nextjs";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { type NavGroup, hrefFor, isActive } from "@/lib/v2/nav";
import { OrgSwitcher } from "./OrgSwitcher";

/*
 * The workspace's frame: a lean top bar, a persistent sidebar, and the page.
 *
 * It replaces the public-site `Header` rather than sitting beside it. That header's three chips
 * (App, Evidence, Docs) are a visitor's map of the marketing site; inside the workspace "App" is
 * where you already are and "Evidence" is in the sidebar, and two bars competing for the top of
 * every page would cost a signed-in user height on every screen for links they do not need there.
 * The wordmark stays, so the way back to the public site is still one click.
 *
 * The groups arrive already filtered by role. Filtering here would ship the admin-only routes to a
 * member's browser; the server decides what a member is shown.
 */
export function AppFrame({
  groups,
  orgSegment,
  children,
}: {
  groups: NavGroup[];
  orgSegment: string;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  // A drawer that stayed open after choosing a destination would cover the page just navigated to.
  // biome-ignore lint/correctness/useExhaustiveDependencies: closing on every route change is the point.
  useEffect(() => setOpen(false), [pathname]);

  return (
    <div className={`app-frame${open ? " nav-open" : ""}`}>
      <header className="app-topbar">
        <button
          type="button"
          className="nav-toggle"
          aria-expanded={open}
          aria-controls="app-sidebar"
          onClick={() => setOpen((o) => !o)}
        >
          {open ? "Close" : "Menu"}
        </button>
        <Link href="/" className="wordmark" title="SealedRFQ: back to the public site">
          Sealed<em>RFQ</em>
        </Link>
        <div className="spacer" />
        {/* The person, not the company: "Manage account" goes to /app/profile, which is distinct from
            /app/[org]/profile. They are different identity layers and must not share a page. */}
        <UserButton userProfileMode="navigation" userProfileUrl="/app/profile" />
      </header>

      <div className="app-body">
        <nav id="app-sidebar" className="app-sidebar" aria-label="Workspace">
          <div className="app-switcher">
            <OrgSwitcher />
          </div>
          {groups.map((g) => (
            <div className="nav-group" key={g.heading}>
              <div className="nav-heading">{g.heading}</div>
              {g.items.map((item) => {
                const active = isActive(item, orgSegment, pathname);
                return (
                  <Link
                    key={item.href}
                    href={hrefFor(item, orgSegment)}
                    className={`nav-item${active ? " is-active" : ""}`}
                    aria-current={active ? "page" : undefined}
                  >
                    {item.label}
                    {item.external && <span aria-hidden="true"> ↗</span>}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>
        {open && <button type="button" className="nav-scrim" aria-label="Close menu" onClick={() => setOpen(false)} />}
        <main className="shell app-main">{children}</main>
      </div>
    </div>
  );
}
