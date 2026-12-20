/**
 * Header variant-switcher navigation targets.
 *
 * Each production variant lives on its own worldmonitor.app subdomain. The
 * switcher only emits that absolute URL when the page itself is served from a
 * production host (`worldmonitor.app` or a `*.worldmonitor.app` subdomain):
 * desktop, localhost and self-hosted installs have no such subdomains, and an
 * absolute link there would navigate the dashboard away to the upstream
 * production site instead of staying in-page (#).
 *
 * Dependency-free on purpose: this module is unit-tested directly and must not
 * pull in the panel-layout DOM graph.
 */

/** Absolute production dashboard URL per variant. */
export const VARIANT_SWITCHER_DASHBOARD_URLS = {
  full: 'https://www.worldmonitor.app/dashboard',
  tech: 'https://tech.worldmonitor.app/dashboard',
  finance: 'https://finance.worldmonitor.app/dashboard',
  commodity: 'https://commodity.worldmonitor.app/dashboard',
  energy: 'https://energy.worldmonitor.app/dashboard',
  happy: 'https://happy.worldmonitor.app/dashboard',
} as const;

/**
 * Whether a hostname serves the hosted production site. Only
 * `worldmonitor.app` and its subdomains are production hosts: localhost,
 * desktop and self-hosted installs are not, and variant links / navigation
 * must not resolve to upstream subdomains there.
 */
export function isProductionWebHost(hostname: string | undefined): boolean {
  const host = (hostname ?? '').toLowerCase();
  return host === 'worldmonitor.app' || host.endsWith('.worldmonitor.app');
}

/**
 * Whether a hostname is a loopback dev server. On these hosts the in-app
 * variant switcher switches variants via localStorage + reload instead of
 * navigating to another subdomain.
 */
export function isLocalDevHost(hostname: string | undefined): boolean {
  const host = (hostname ?? '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1';
}

/**
 * The href the header switcher uses for `targetVariant`.
 *
 * `isProductionWeb` must be true only when the current page is served from a
 * hosted `worldmonitor.app` host. On every other host (desktop, localhost,
 * self-hosted) the link stays `#` so a click never leaves the current site.
 */
export function variantSwitcherHref(
  targetVariant: keyof typeof VARIANT_SWITCHER_DASHBOARD_URLS,
  currentVariant: string,
  isProductionWeb: boolean,
): string {
  return isProductionWeb && currentVariant !== targetVariant
    ? VARIANT_SWITCHER_DASHBOARD_URLS[targetVariant]
    : '#';
}
