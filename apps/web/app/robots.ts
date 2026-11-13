import type { MetadataRoute } from "next";

/**
 * `/robots.txt`, and it exists for one reason: **a crawler that fetches a pack download url writes a
 * permanent row into a buyer's addendum notification scope.**
 *
 * `pack_downloads` carries a buyer SELECT and an INSERT policy and nothing else (0025), so there is
 * no UPDATE and no DELETE path through the application role — not for the buyer whose tender it is.
 * A crawler keeps no cookies, so every pass mints a fresh `anon_token` and adds another phantom
 * anonymous supplier to the list the spec hangs "reasonable efforts to reach every supplier that
 * downloaded" on. Nobody has to do anything for this to happen; it is what an indexable page with
 * followable links means.
 *
 * `rel="nofollow"` on the page's anchors and `noindex, nofollow` on the page and on the route are
 * the other two controls, and neither is this one. Those are read *after* a fetch, so they keep the
 * url out of an index and stop the next crawler; a `Disallow` is read *before* the fetch and is the
 * only one of the three that prevents the row. Three controls that fail differently, for a row that
 * cannot be taken back.
 *
 * WHY `/tender/` AND NOT A NARROWER WILDCARD OVER THE DOWNLOAD PATHS ALONE. Because disallowing
 * only the downloads would leave the page crawlable, and a page in an index is a stream of visitors
 * to links a crawler is
 * merely asked not to follow. Whether an openly-advertised tender *should* be discoverable through
 * a search engine is a real product question and 0026 defers exactly that one — "it is a product
 * decision about tender discovery" — so the conservative answer holds until somebody decides, and
 * reversing it is one line here plus `robots` in the page's metadata. The pack is reachable by its
 * url with no account either way, which is what the spec requires; being *findable* is the separate
 * thing.
 *
 * `allow: "/"` first so this file changes nothing else. Before it there was no `robots.txt` at all,
 * which crawlers treat as "fetch anything", and that is what the allow restates — the whole effect
 * of adding this file is the one `Disallow` below.
 *
 * A compliant crawler only. This is a request, not a gate: `robots.txt` is honoured by convention,
 * and anything that ignores it is already past `nofollow` too. The gate against *volume* is rate
 * limiting the route, which `packAccess.ts` names as the answer to this class of abuse and which
 * nothing in this application does yet.
 *
 * `/robots.txt` must also be listed in `proxy.ts`'s public routes. The `config.matcher` there
 * excludes paths by file extension and `.txt` is not one of them, so without the entry Clerk would
 * protect this file and a crawler would be redirected to a sign-in page — which would make every
 * rule above unreadable and, with the page's `nofollow`, leave the download urls defended by two
 * after-the-fact headers.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: ["/tender/"] }],
  };
}
