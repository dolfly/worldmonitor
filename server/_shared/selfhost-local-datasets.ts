/**
 * Self-hosted premium datasets that are fully recreatable from LOCAL data.
 *
 * DO-686 (R11): these RPC paths are the "Pro Intelligence Suite" datasets
 * (docs/audits/self-host-feature-gap.md §4.2 P6) plus the resilience
 * score/ranking. Every one of them reads data the operator's own `seeders`
 * profile has already computed into the local Redis — from free, publicly
 * redistributable upstream sources (USGS, BGS, UN WPP, World Bank, ILOSTAT,
 * USDA FAS, FAOSTAT, SIPRI, SGE/COMEX). None of them spends a paid per-call
 * upstream key or an LLM budget, so serving them locally spends nothing extra.
 *
 * In docker self-host mode with `SELFHOST_UNLOCK_ALL=1`, the gateway lets a
 * browser without a desktop key reach these paths through the LOCAL handler
 * instead of the premium tier / bearer gate, so the data arrives from the
 * install's own Redis rather than a hosted relay. Paid-upstream lookups
 * (AviationStack / TravelPayouts / Wingbits), the LLM-backed analysis routes,
 * the API-only surface (/api/v2/, MCP, OAuth) and account-private history stay
 * gated exactly as before.
 *
 * Every path here is a subset of PREMIUM_RPC_PATHS. Keep the two registries
 * consistent: adding a path here that is not premium-gated would silently
 * weaken no gate, and removing one leaves it relay-gated — both are fail-safe
 * in the wrong direction, so a drift only ever keeps a dataset locked, never
 * opens a paid/private surface.
 */

export const SELFHOST_LOCAL_DATASET_PATHS = new Set<string>([
  // Physical-vs-paper metals (#6436 series, #6448 index). SGE benchmark pages
  // + the install's own COMEX futures + FX snapshot. No paid key.
  '/api/market/v1/get-physical-premiums',
  '/api/market/v1/get-physical-divergence-index',
  // Mineral production/processing concentration (#6439) and the commodity
  // supply-vulnerability scoring over it (#6449). USGS MCS (public domain) +
  // BGS (Open Government Licence). IEA is deliberately skipped (redistribution).
  '/api/supply-chain/v1/get-mineral-production',
  '/api/supply-chain/v1/get-country-vulnerabilities',
  '/api/supply-chain/v1/get-chokepoint-dependencies',
  '/api/supply-chain/v1/list-vulnerability-rankings',
  // Arms-supplier dependency + World Bank military capacity (#6438).
  // SIPRI + World Bank WDI, both free.
  '/api/military/v1/get-defense-industrial-base',
  // Demographics capability: UN WPP 2024 + UNESCO UIS (via World Bank) + ILOSTAT.
  '/api/resilience/v1/get-demographics-capability',
  // Food stocks: USDA FAS PSD (free API key) + FAOSTAT Food Balances.
  '/api/resilience/v1/get-food-stocks',
  // Resilience indicators / score / ranking: computed locally from the
  // World Bank WGI, FAO, IMF and other static sources the seeders already
  // write. The score/ranking self-warm on first read if not pre-seeded.
  '/api/resilience/v1/get-resilience-indicators',
  '/api/resilience/v1/get-resilience-score',
  '/api/resilience/v1/get-resilience-ranking',
]);

/** True when a docker self-host install recreates `pathname` from local Redis data. */
export function isSelfHostLocalDatasetPath(pathname: string): boolean {
  return SELFHOST_LOCAL_DATASET_PATHS.has(pathname);
}
