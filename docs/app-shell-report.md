# App shell and navigation report

## Built
- `apps/web/lib/v2/nav.ts`: the destinations as data (groups, hrefs, `adminOnly`), `ADMIN_ROLE = "org:admin"`, active-item and role filtering.
- `apps/web/components/v2/AppFrame.tsx`: client frame with a lean top bar (menu toggle, wordmark, Clerk `<UserButton userProfileMode="navigation" userProfileUrl="/app/profile" />`) and a persistent left sidebar with the `OrgSwitcher` at its top. Active item is derived from `usePathname()`; a request detail page keeps Inbox lit.
- `apps/web/app/app/[org]/layout.tsx`: still calls `requireOrg(params.org)` once (no second lookup), then `auth().has({ role: "org:admin" })` to filter groups on the server, so admin-only routes are never sent to a member's browser. Hrefs are built from `orgSegment`.
- `/app/profile` (`app/app/profile/[[...rest]]/page.tsx`): Clerk `<UserProfile path="/app/profile" routing="path" />`, outside `[org]`, holding nothing about an organisation. Catch-all because Clerk owns its tab sub-paths.
- Honest placeholders: `/app/[org]/{directory,profile,agents,audit}` and `settings/{members,wallets}`, each calling `requireOrg`, saying what will live there and what it will be built from. No data.
- CSS appended to `ledger.css`: mono labels, hairline rules, paper ground, red left-border for the active item.
- `apps/web/test/nav.test.ts`: 7 tests, including a resolver that walks `app/` as Next does and fails if any sidebar href lacks a `page.tsx`; a negative control for the resolver; admin gating; real role string; person/company profile separation.

## Header decision
The app shell has its own leaner top bar and does NOT render the public `Header`. Its chips (App, Evidence, Docs) are a visitor's map; in the workspace "App" is where you are, "Evidence" is in the sidebar, and two bars would cost height on every page. The wordmark links to `/`, so the way back to the public site remains.

## Phone width (<=900px)
Sidebar is off-canvas (`transform: translateX(-100%)`, `visibility: hidden`), opened by a "Menu" button in the top bar as a drawer over the page with a scrim; it closes on route change, scrim click, or the button. Content keeps full width; transform takes the drawer out of layout so no horizontal scroll is added. Not verified in a browser (see below).

## Tests
- Before: apps/web 233 tests / 32 files; root `pnpm test` 8/8.
- After: apps/web 240 tests / 33 files; root `pnpm test` 8/8 successful.
- `npx tsc --noEmit` in apps/web: clean (no output). Biome not run (it ignores `apps/web`).
- First tsc run caught `{id}` in placeholder JSX text (read as an expression); fixed to `[id]`.

## Unsure / not verified
- The dev server on 3111 redirects every `/app/*` route to Clerk sign-in (307) for an unauthenticated request, and I had no signed-in session, so I could not look at the sidebar rendered, the drawer, or Clerk's "Manage account" navigation. Verified only by tsc, tests, and the proxy responding 307 rather than 500. Someone should click through once signed in, as admin and as member.
- A static `/app/profile` outranks `[org]`, so an organisation whose slug is literally "profile" would be unreachable by slug.
- `/app/profile` is protected by `proxy.ts` (not in the public list); a session still owing the organisation task is sent to sign-in first, which seems acceptable.
- The sidebar only hides the settings doors; the placeholder pages do not themselves refuse a member. The real pages that replace them must check the role.
- `has()` evaluated in the layout means every org page does an extra `auth()` call; it is cheap (session claims) but is not the memoised path `requireOrg` uses.
