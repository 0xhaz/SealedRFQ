import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createRouteMatcher } from "@clerk/nextjs/server";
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

/**
 * The public route patterns, read out of `proxy.ts` itself rather than copied into this file.
 *
 * A copy would be a second list, and a second list is a test that keeps passing after somebody
 * deletes the entry from the first one — which is the single failure these tests exist to prevent.
 * So the source is parsed, and a parse that finds nothing throws instead of returning `[]`: an
 * empty list would make every assertion below vacuous.
 */
function publicRoutePatterns(): string[] {
  const src = readFileSync(join(process.cwd(), "proxy.ts"), "utf8");
  const open = src.indexOf("createRouteMatcher([");
  const close = src.indexOf("]);", open);
  if (open === -1 || close === -1) {
    throw new Error("proxy.ts no longer declares its public routes as createRouteMatcher([…]);");
  }
  const found = [...src.slice(open, close).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  if (found.length === 0) throw new Error("proxy.ts's public route list parsed as empty");
  return found;
}

type Matchable = Parameters<ReturnType<typeof createRouteMatcher>>[0];

/** The least a Clerk route matcher needs, which is a parsed URL. */
const at = (pathname: string) =>
  ({ nextUrl: new URL(`https://sealedrfq.test${pathname}`) }) as unknown as Matchable;

const TENDER = "11111111-2222-3333-4444-555555555555";
const DOCUMENT = "66666666-7777-8888-9999-aaaaaaaaaaaa";

/** Paths that must never be reachable without a session, whatever the public list grows into. */
const GUARDED = [
  "/app",
  "/app/acme/inbox",
  "/app/acme/requests/new",
  `/app/acme/requests/${TENDER}`,
  `/app/acme/requests/${TENDER}/pack`,
  "/app/acme/settings/members",
  "/app/profile",
];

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
    expect(
      readFileSync(join(process.cwd(), "app/app/profile/[[...rest]]/page.tsx"), "utf8"),
    ).toContain("UserProfile");
    expect(items.some((i) => i.href === "/app/profile")).toBe(false);
  });
});

/**
 * The public pack surface: it has to exist, it has to be reachable with no session, and the entry
 * that makes it reachable must not reach anything else.
 *
 * Written against `proxy.ts`'s own list, parsed from the file, and fed to Clerk's own
 * `createRouteMatcher` — so these fail if the entry is removed, if it is renamed, if the matcher
 * stops being built there, and if the pattern is ever widened into one that also matches `/app`.
 * Asserting on a copy of the list, or on the presence of the string `/tender(.*)` anywhere in the
 * file, would do none of those.
 */
describe("the published pack is public", () => {
  it("serves the pack page and its download route", () => {
    expect(resolves(`/tender/${TENDER}`)).toBe(true);
    // A `route.ts` is not a `page.tsx`, so the resolver above cannot see it.
    expect(
      existsSync(join(process.cwd(), "app/tender/[request]/download/[document]/route.ts")),
    ).toBe(true);
    // The four-way absence is a rendered state and not a thrown error, so the boundary has to be
    // there for `notFound()` to land in.
    expect(existsSync(join(process.cwd(), "app/tender/[request]/not-found.tsx"))).toBe(true);
  });

  it("lists the pack page and the download route as public in proxy.ts", () => {
    const isPublic = createRouteMatcher(publicRoutePatterns());
    expect(isPublic(at("/tender"))).toBe(true);
    expect(isPublic(at(`/tender/${TENDER}`))).toBe(true);
    expect(isPublic(at(`/tender/${TENDER}/download/${DOCUMENT}`))).toBe(true);
  });

  it("notices the parsed list, so the assertions above cannot pass vacuously", () => {
    const patterns = publicRoutePatterns();
    // Two entries that predate this surface. If the parser silently returns the wrong thing, these
    // go first and the failure names the parser rather than the tender entry.
    expect(patterns).toContain("/api/clerk/webhook");
    expect(patterns).toContain("/.well-known/agent-card.json");
    // And the list with the tender entries taken out must refuse the pack page — otherwise some
    // other entry is already matching it and the test above proves nothing about the tender ones.
    const without = createRouteMatcher(patterns.filter((p) => !p.startsWith("/tender")));
    expect(without(at(`/tender/${TENDER}`))).toBe(false);
    expect(without(at(`/tender/${TENDER}/download/${DOCUMENT}`))).toBe(false);
  });

  it("opens nothing under /app", () => {
    const tenderOnly = createRouteMatcher(
      publicRoutePatterns().filter((p) => p.startsWith("/tender")),
    );
    // Guards itself: a filter that matched nothing would make the loop below trivially true.
    expect(tenderOnly(at(`/tender/${TENDER}`))).toBe(true);
    for (const path of GUARDED) expect([path, tenderOnly(at(path))]).toEqual([path, false]);
  });

  it("keeps every guarded path guarded by the whole list", () => {
    const isPublic = createRouteMatcher(publicRoutePatterns());
    const open = GUARDED.filter((p) => isPublic(at(p)));
    expect(open).toEqual([]);
  });

  it("publishes the segment and its children, not every path that starts with those letters", () => {
    /*
     * Clerk's patterns are prefixes, not segments: `/audit(.*)` publishes `/auditfoo` as well as
     * `/audit/1`, and `/tender(.*)` would publish `/tenderfoo`. Nothing of those names exists, so
     * neither was a live defect — but the pack surface is the one that will grow siblings, and a
     * `/tenders` or `/tender-admin` that is public because of a prefix nobody re-read is the accident
     * `proxy.ts` exists to prevent. So the entries are `"/tender"` and `"/tender/(.*)"`, and this is
     * the test that keeps them that way.
     */
    const isPublic = createRouteMatcher(publicRoutePatterns());
    for (const open of ["/tender", `/tender/${TENDER}`, `/tender/${TENDER}/download/${DOCUMENT}`]) {
      expect([open, isPublic(at(open))]).toEqual([open, true]);
    }
    for (const shut of ["/tenderfoo", "/tenders", "/tender-admin", "/tenders/1"]) {
      expect([shut, isPublic(at(shut))]).toEqual([shut, false]);
    }
  });

  it("serves robots.txt without a session, and disallows the download path in it", () => {
    /*
     * `app/robots.ts` is the only one of the three crawl controls that prevents a *fetch* rather
     * than an indexing, and a fetch of a download url writes a permanent, unremovable row into the
     * buyer's addendum notification scope. `config.matcher` in `proxy.ts` skips paths by file
     * extension and `.txt` is not among them, so without the public entry Clerk protects the file
     * and every rule in it goes unread.
     */
    const isPublic = createRouteMatcher(publicRoutePatterns());
    expect(isPublic(at("/robots.txt"))).toBe(true);
    const src = readFileSync(join(process.cwd(), "app/robots.ts"), "utf8");
    expect(src).toContain('disallow: ["/tender/"]');
    expect(src).toContain('allow: "/"');
  });
});
