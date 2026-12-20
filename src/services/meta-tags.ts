import { SITE_VARIANT } from '@/config/variant';
import { VARIANT_META } from '@/config/variant-meta';
import { entryUrl, resolveSiteOrigin } from '@/config/site-origin';
import { getCanonicalApiOrigin } from '@/services/runtime';

interface StoryMeta {
  countryCode: string;
  countryName: string;
  ciiScore?: number;
  ciiLevel?: string;
  trend?: string;
  type: 'ciianalysis' | 'crisisalert' | 'dailybrief' | 'marketfocus';
}

const variantMeta = VARIANT_META[SITE_VARIANT] ?? VARIANT_META.full;

/**
 * Resolve the runtime meta entry URLs (canonical / og:url / twitter:url, plus
 * the `og:image` / `twitter:image` default) under the same three-state origin
 * contract as the build-time entry-link rewrite (src/config/site-origin.ts):
 * unset = production (the public absolute URL, byte-for-byte unchanged),
 * "" = root-relative against whatever host serves the page, custom = one fixed
 * absolute origin. Exported so the node:test suite can exercise all three
 * states without Vite's `import.meta.env` machinery.
 */
export function resolveMetaEntryUrls(rawSiteOrigin: string | undefined): {
  canonicalUrl: string;
  defaultImage: string;
} {
  const siteOrigin = resolveSiteOrigin(rawSiteOrigin);
  const canonicalPath = new URL(variantMeta.url).pathname;
  const canonicalUrl = siteOrigin.mode === 'production' ? variantMeta.url : entryUrl(siteOrigin.origin, canonicalPath);
  const publicOrigin = siteOrigin.mode === 'production' ? new URL(variantMeta.url).origin : siteOrigin.origin;
  return {
    canonicalUrl,
    defaultImage: `${publicOrigin}/favico/${SITE_VARIANT === 'full' ? '' : SITE_VARIANT + '/'}og-image.png`,
  };
}

// `meta-tags.ts` hydrates the document AFTER the server-rendered HTML, so it
// must resolve the same origin instead of re-asserting the hardcoded public
// URL (#DO-676). The `typeof` guard keeps the node:test runner (no Vite
// `import.meta.env`) on the production path.
const { canonicalUrl: CANONICAL_URL, defaultImage: DEFAULT_IMAGE } = resolveMetaEntryUrls(
  typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_SITE_ORIGIN : undefined,
);
const API_ORIGIN = getCanonicalApiOrigin();

export function updateMetaTagsForStory(meta: StoryMeta): void {
  const { countryCode, countryName, ciiScore, ciiLevel, trend, type } = meta;

  const title = `${countryName} Intelligence Brief | ${variantMeta.siteName}`;
  const description = generateDescription(ciiScore, ciiLevel, trend, type, countryName);
  const storyUrl = `${API_ORIGIN}/api/story?c=${countryCode}&t=${type}`;
  let imageUrl = `${API_ORIGIN}/api/og-story?c=${countryCode}&t=${type}`;
  if (ciiScore !== undefined) imageUrl += `&s=${ciiScore}`;
  if (ciiLevel) imageUrl += `&l=${ciiLevel}`;

  setMetaTag('title', title);
  setMetaTag('description', description);
  setCanonicalLink(CANONICAL_URL);

  setMetaTag('og:title', title);
  setMetaTag('og:description', description);
  setMetaTag('og:url', storyUrl);
  setMetaTag('og:image', imageUrl);

  setMetaTag('twitter:title', title);
  setMetaTag('twitter:description', description);
  setMetaTag('twitter:url', storyUrl);
  setMetaTag('twitter:image', imageUrl);

  try {
    sessionStorage.setItem('storyMeta', JSON.stringify(meta));
  } catch {
    // Story metadata remains correct for the current document without persistence.
  }
}

export function resetMetaTags(): void {
  document.title = variantMeta.title;

  setMetaTag('title', variantMeta.title);
  setMetaTag('description', variantMeta.description);
  setCanonicalLink(CANONICAL_URL);
  setMetaTag('og:title', variantMeta.title);
  setMetaTag('og:description', variantMeta.description);
  setMetaTag('og:url', CANONICAL_URL);
  setMetaTag('og:image', DEFAULT_IMAGE);
  setMetaTag('twitter:title', variantMeta.title);
  setMetaTag('twitter:description', variantMeta.description);
  setMetaTag('twitter:url', CANONICAL_URL);
  setMetaTag('twitter:image', DEFAULT_IMAGE);

  try {
    sessionStorage.removeItem('storyMeta');
  } catch {
    // Resetting the current document must not depend on storage availability.
  }
}

function generateDescription(
  score?: number,
  level?: string,
  trend?: string,
  type?: string,
  countryName?: string
): string {
  const parts: string[] = [];

  if (score !== undefined && level) {
    parts.push(`${countryName} has an instability score of ${score}/100 (${level})`);
  }

  if (trend) {
    const trendText = trend === 'rising' ? 'trending upward' : trend === 'falling' ? 'trending downward' : 'stable';
    parts.push(`Risk is ${trendText}`);
  }

  const typeDescriptions: Record<string, string> = {
    ciianalysis: 'Full intelligence analysis with military posture and prediction markets',
    crisisalert: 'Crisis-focused briefing with convergence alerts',
    dailybrief: 'AI-synthesized daily briefing of top stories',
    marketfocus: 'Prediction market probabilities and market-moving events',
  };

  if (type && typeDescriptions[type]) {
    parts.push(typeDescriptions[type]);
  }

  return `${variantMeta.siteName} ${parts.join('. ')}. Free, open-source geopolitical intelligence.`;
}

function setMetaTag(property: string, content: string): void {
  const existing = document.querySelector(`meta[property="${property}"], meta[name="${property}"]`);
  if (existing) existing.remove();

  const meta = document.createElement('meta');
  if (property.startsWith('og:')) {
    meta.setAttribute('property', property);
  } else {
    meta.setAttribute('name', property);
  }
  meta.setAttribute('content', content);
  document.head.appendChild(meta);
}

function setCanonicalLink(href: string): void {
  let link = document.querySelector('link[rel="canonical"]') as HTMLLinkElement;
  if (!link) {
    link = document.createElement('link');
    link.setAttribute('rel', 'canonical');
    document.head.appendChild(link);
  }
  link.setAttribute('href', href);
}

export function parseStoryParams(url: URL): StoryMeta | null {
  const countryCode = url.searchParams.get('c');
  const type = url.searchParams.get('t') || 'ciianalysis';

  if (!countryCode || !/^[A-Z]{2,3}$/i.test(countryCode)) return null;

  const validTypes: StoryMeta['type'][] = ['ciianalysis', 'crisisalert', 'dailybrief', 'marketfocus'];
  const safeType: StoryMeta['type'] = validTypes.includes(type as StoryMeta['type'])
    ? (type as StoryMeta['type'])
    : 'ciianalysis';

  const countryNames: Record<string, string> = {
    UA: 'Ukraine', RU: 'Russia', CN: 'China', US: 'United States',
    IR: 'Iran', IL: 'Israel', TW: 'Taiwan', KP: 'North Korea',
    SA: 'Saudi Arabia', TR: 'Turkey', PL: 'Poland', DE: 'Germany',
    FR: 'France', GB: 'United Kingdom', IN: 'India', PK: 'Pakistan',
    SY: 'Syria', YE: 'Yemen', MM: 'Myanmar', VE: 'Venezuela',
  };

  return {
    countryCode: countryCode.toUpperCase(),
    countryName: countryNames[countryCode.toUpperCase()] || countryCode.toUpperCase(),
    type: safeType,
  };
}

export function initMetaTags(): void {
  const url = new URL(window.location.href);

  if (url.pathname === '/story' || url.searchParams.has('c')) {
    const params = parseStoryParams(url);
    if (params) {
      updateMetaTagsForStory(params);
    }
  } else {
    resetMetaTags();
  }
}
