// Pure helpers for tracked product conversion CTAs across crawlable corpus and
// live topic pages (no Node or DOM builtins so Edge/corpus modules share safely).

const HANDOFF_UMAMI_EVENT = 'corpus-product-cta-click';

/**
 * Add tracked attribution params to a root-relative `targetPath`.
 *
 * With an absolute `baseUrl` this is exactly the existing `new URL(targetPath,
 * baseUrl)` + `searchParams.set` behavior, so the production corpus output stays
 * byte-for-byte identical. With an empty `baseUrl` (relative / same-origin mode
 * from `VITE_SITE_ORIGIN=`) `new URL` throws on a relative base, so the query is
 * composed from the raw path instead — the same root-relative URL a visitor
 * follows, with the same UTM params.
 */
function appendAttribution(targetPath, baseUrl, params) {
  if (baseUrl) {
    const url = new URL(targetPath, baseUrl);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    return url.toString();
  }

  const hashIndex = targetPath.indexOf('#');
  const fragment = hashIndex === -1 ? '' : targetPath.slice(hashIndex);
  const pathAndQuery = hashIndex === -1 ? targetPath : targetPath.slice(0, hashIndex);
  const queryIndex = pathAndQuery.indexOf('?');
  const path = queryIndex === -1 ? pathAndQuery : pathAndQuery.slice(0, queryIndex);
  const search = new URLSearchParams(queryIndex === -1 ? '' : pathAndQuery.slice(queryIndex + 1));
  for (const [key, value] of Object.entries(params)) {
    search.set(key, value);
  }
  const query = search.toString();
  return `${path}${query ? `?${query}` : ''}${fragment}`;
}

export function withCorpusContentAttribution(
  baseUrl,
  targetPath,
  { source, campaign, destination, placement },
) {
  return appendAttribution(targetPath, baseUrl, {
    wm_content_source: source,
    wm_content_medium: 'owned-content',
    wm_content_campaign: campaign,
    wm_content_destination: destination,
    wm_content_placement: placement,
  });
}

export { appendAttribution };

export function corpusHandoffAttributes(
  { source, campaign, destination, placement },
  escapeHtml,
) {
  const dimensions = {
    source,
    medium: 'owned-content',
    campaign,
    destination,
    placement,
  };
  const attrs = Object.entries(dimensions)
    .flatMap(([key, value]) => [
      `data-umami-event-${key}="${escapeHtml(value)}"`,
      `data-umami-event-content-${key}="${escapeHtml(value)}"`,
    ])
    .join(' ');
  return `data-wm-content-link data-umami-event="${HANDOFF_UMAMI_EVENT}" ${attrs}`;
}

export function renderCorpusProductHandoff({
  baseUrl,
  source,
  campaign,
  placementPrefix,
  escapeHtml,
  proLabel = 'Explore Pro alerts & workspace',
  note = 'Need automated alerts, higher limits, or programmatic access?',
  compact = false,
}) {
  const links = [
    {
      href: '/pro#pricing',
      destination: 'pro',
      placement: `${placementPrefix}-pro`,
      label: proLabel,
    },
    {
      href: '/docs/api-reference',
      destination: 'api',
      placement: `${placementPrefix}-api`,
      label: compact ? 'API' : 'API Reference',
    },
    {
      href: '/docs/mcp-quickstart',
      destination: 'mcp',
      placement: `${placementPrefix}-mcp`,
      label: compact ? 'MCP' : 'MCP Quickstart',
    },
  ];
  const anchors = links.map((item) => {
    const href = withCorpusContentAttribution(baseUrl, item.href, {
      source,
      campaign,
      destination: item.destination,
      placement: item.placement,
    });
    const attrs = corpusHandoffAttributes(
      {
        source,
        campaign,
        destination: item.destination,
        placement: item.placement,
      },
      escapeHtml,
    );
    return `<a ${attrs} href="${escapeHtml(href)}">${escapeHtml(item.label)}</a>`;
  });
  if (compact) {
    return `      <p class="handoff-note" data-product-handoffs>${anchors.join(' · ')}</p>`;
  }
  const items = anchors.map((anchor) => `        <li>${anchor}</li>`).join('\n');
  return `      <div class="product-handoff" data-product-handoffs>
        <p class="handoff-note">${escapeHtml(note)}</p>
        <ul class="related">
${items}
        </ul>
      </div>`;
}
