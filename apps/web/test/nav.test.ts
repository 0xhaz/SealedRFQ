import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ADMIN_ROLE, NAV, hrefFor, isActive, visibleGroups } from "../lib/v2/nav";

/**
 * Resolve a URL against the `app/` directory the way Next does: a static segment beats a dynamic
 * `[param]` one, and a route exists only if the folder it lands in holds a `page.tsx`. Route
 * groups are not used under /app, so they are not modelled.
 */
function resolves(pathname: string): boolean {
  let dir = join(process.cwd(), "app");
  for (const seg of pathname.split("/").filter(Boolean)) {
    const entries = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
    const next =
      entries.find((e) => e.name === seg) ?? entries.find((e) => /^\[[^.\]]+\]$/.test(e.name));
    if (!next) return false;
    dir = join(dir, next.name);
  }
  // An optional catch-all (`[[...rest]]`) also answers its own parent path.
  return existsSync(join(dir, "page.tsx")) || existsSync(join(dir, "[[...rest]]", "page.tsx"));
}

const items = NAV.flatMap((g) => g.items);

describe("workspace navigation", () => {
  it("points every sidebar entry at a route that exists", () => {
    const dead = items.filter((i) => !resolves(hrefFor(i, "acme"))).map((i) => i.href);
    expect(dead).toEqual([]);
  });

  it("notices a route that does not exist", () => {
    // Guards the resolver itself: a check that cannot fail proves nothing.
    expect(resolves("/app/acme/no-such-page")).toBe(false);
  });

  it("builds hrefs from the organization segment, including an id", () => {
    expect(hrefFor(items[0], "org_123")).toBe("/app/org_123/inbox");
  });

  it("hides exactly the two settings entries from a member", () => {
    const shown = visibleGroups(false).flatMap((g) => g.items.map((i) => i.label));
    expect(shown).not.toContain("Members & roles");
    expect(shown).not.toContain("Wallets & signers");
    expect(visibleGroups(true).flatMap((g) => g.items)).toHaveLength(items.length);
    expect(items.filter((i) => i.adminOnly)).toHaveLength(2);
  });

  it("gates on Clerk's real role key", () => {
    expect(ADMIN_ROLE).toBe("org:admin");
  });

  it("marks the active entry from the pathname", () => {
    const inbox = items.find((i) => i.label === "Inbox");
    const create = items.find((i) => i.label === "New request");
    if (!inbox || !create) throw new Error("missing items");
    expect(isActive(inbox, "acme", "/app/acme/inbox")).toBe(true);
    expect(isActive(inbox, "acme", "/app/acme/requests/abc")).toBe(true);
    expect(isActive(inbox, "acme", "/app/acme/requests/new")).toBe(false);
    expect(isActive(create, "acme", "/app/acme/requests/new")).toBe(true);
  });

  it("keeps the person's profile apart from the company's", () => {
    expect(resolves("/app/profile")).toBe(true);
    expect(readFileSync(join(process.cwd(), "app/app/profile/[[...rest]]/page.tsx"), "utf8")).toContain(
      "UserProfile",
    );
    expect(items.some((i) => i.href === "/app/profile")).toBe(false);
  });
});
