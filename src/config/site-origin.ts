/**
 * Build-time origin for a page's OWN entry links — `<link rel="canonical">`,
 * `og:url` / `twitter:url`, hreflang alternates, the `og:image` / `twitter:image`
 * social cards, and the JSON-LD `@id` / `url` / `screenshot` / breadcrumb values
 * that describe the dashboard page itself.
 *
 * Upstream keeps these absolute (`https://www.worldmonitor.app`) on purpose: the
 * self-hosted nginx sends `X-Robots-Tag: noindex`, so an absolute canonical keeps
 * a private copy out of search results instead of competing with the official
 * pages (see SELF_HOSTING.md "Search & indexing"). That is fine for a read-only
 * mirror, but a fork that IS the deployment wants its entry links to resolve on
 * its own host — the bug this module fixes: a visitor/crawler following the
 * homepage canonical or a "进入 dashboard" link landed on the public site.
 *
 * Three build-time states, selected by `VITE_SITE_ORIGIN`:
 *   - unset                 → "production": `https://www.worldmonitor.app`
 *     (leaves the upstream public build byte-for-byte unchanged).
 *   - "" (empty string)     → "relative": root-relative entry links that resolve
 *     against whatever host serves the page. A self-hosted fork wants this,
 *     because one image serves both an internal IP and a public reverse-proxy
 *     host and an absolute origin can only be right for one of them.
 *   - "https://example.com" → "custom": entry links against one fixed absolute
 *     origin (no trailing slash).
 *
 * Pure and dependency-free so `vite.config.ts` (Node, `process.env`) and the
 * `node:test` suites can both use it without Vite's `import.meta.env` machinery.
 */

export const PRODUCTION_SITE_ORIGIN = 'https://www.worldmonitor.app';

export type SiteOriginMode = 'production' | 'relative' | 'custom';

export interface ResolvedSiteOrigin {
  /** production | relative | custom */
  mode: SiteOriginMode;
  /**
   * Origin WITHOUT a trailing slash. `''` in relative mode; otherwise an
   * absolute `https://` origin.
   */
  origin: string;
}

export function resolveSiteOrigin(raw: string | undefined): ResolvedSiteOrigin {
  if (raw === undefined) {
    return { mode: 'production', origin: PRODUCTION_SITE_ORIGIN };
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { mode: 'relative', origin: '' };
  }
  return { mode: 'custom', origin: trimmed.replace(/\/+$/, '') };
}

/** Resolve a root-relative path against the configured site origin. */
export function entryUrl(origin: string, path: string): string {
  return `${origin}${path}`;
}

/** Origin form used by `url: "<origin>/"` and breadcrumb `item` values. */
export function rootUrl(origin: string): string {
  return origin === '' ? '/' : `${origin}/`;
}

// Match a preconnect <link> to the two cloud origins regardless of attribute
// order (rel before/after href), so a harmless reorder in index.html cannot
// silently disable the self-host cleanup.
const API_PRECONNECT_RE =
  /[ \t]*<link\b(?=[^>]*\brel=["']preconnect["'])(?=[^>]*\bhref=["']https:\/\/api\.worldmonitor\.app["'])[^>]*>\r?\n?/g;
const MAPS_PRECONNECT_RE =
  /[ \t]*<link\b(?=[^>]*\brel=["']preconnect["'])(?=[^>]*\bhref=["']https:\/\/maps\.worldmonitor\.app["'])[^>]*>\r?\n?/g;

/**
 * Rewrite the dashboard shell's entry links for a self-hosted build.
 *
 * In production mode this returns the HTML unchanged. Otherwise it replaces the
 * production origin on every entry URL with the configured origin (empty →
 * root-relative), then drops the two cloud preconnects, which a same-origin
 * self-host does not use:
 *   - `api.worldmonitor.app`  → the cloud API; a self-host serves `/api/*`
 *     same-origin (`src/services/runtime.ts` already keeps API traffic local for
 *     non-worldmonitor.app hosts).
 *   - `maps.worldmonitor.app` → the country-boundary-overrides data source,
 *     already configurable via `VITE_COUNTRY_OVERRIDES_URL` (SELF_HOSTING.md).
 *
 * Deliberately scoped to the dashboard entry (`index.html`): it is the only
 * surface whose canonical/JSON-LD/prose point back at the public site, and the
 * other HTML entries (mcp-upgrade, mcp-grant, verify, embed) describe cloud MCP
 * / verification flows whose docs and plans links must stay on the public site.
 */
export function rewriteEntryLinks(html: string, resolved: ResolvedSiteOrigin): string {
  if (resolved.mode === 'production') return html;
  const { origin } = resolved;

  const out = html
    // Attribute href/content and JSON-LD values that name this page.
    .split('https://www.worldmonitor.app').join(origin)
    .split('https://worldmonitor.app').join(origin)
    // The SEO summary / noscript prose spells the canonical URL without the
    // scheme ("… at www.worldmonitor.app/dashboard …"). The scheme-less form
    // only survives the replacements above in prose, so this targets prose.
    .split('www.worldmonitor.app/dashboard').join(entryUrl(origin, '/dashboard'));

  return out.replace(API_PRECONNECT_RE, '').replace(MAPS_PRECONNECT_RE, '');
}
