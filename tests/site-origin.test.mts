import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  PRODUCTION_SITE_ORIGIN,
  entryUrl,
  resolveSiteOrigin,
  rewriteEntryLinks,
  rootUrl,
} from '../src/config/site-origin';

describe('resolveSiteOrigin', () => {
  it('defaults to the upstream public origin when VITE_SITE_ORIGIN is unset', () => {
    assert.deepEqual(resolveSiteOrigin(undefined), {
      mode: 'production',
      origin: PRODUCTION_SITE_ORIGIN,
    });
  });

  it('treats an empty string as relative (same-origin) mode', () => {
    assert.deepEqual(resolveSiteOrigin(''), { mode: 'relative', origin: '' });
    assert.deepEqual(resolveSiteOrigin('   '), { mode: 'relative', origin: '' });
  });

  it('treats a non-empty value as a custom absolute origin and trims the trailing slash', () => {
    assert.deepEqual(resolveSiteOrigin('https://monitor.example.com'), {
      mode: 'custom',
      origin: 'https://monitor.example.com',
    });
    assert.deepEqual(resolveSiteOrigin('https://monitor.example.com///'), {
      mode: 'custom',
      origin: 'https://monitor.example.com',
    });
  });
});

describe('entryUrl / rootUrl', () => {
  it('resolves root-relative paths against an absolute origin', () => {
    assert.equal(entryUrl('https://www.worldmonitor.app', '/dashboard'), 'https://www.worldmonitor.app/dashboard');
    assert.equal(rootUrl('https://www.worldmonitor.app'), 'https://www.worldmonitor.app/');
  });

  it('keeps paths root-relative in same-origin mode', () => {
    assert.equal(entryUrl('', '/dashboard'), '/dashboard');
    assert.equal(rootUrl(''), '/');
  });
});

const DASHBOARD_HEAD = `<!DOCTYPE html>
<html lang="en">
  <head>
    <link rel="canonical" href="https://www.worldmonitor.app/dashboard" />
    <link rel="alternate" hreflang="x-default" href="https://www.worldmonitor.app/dashboard" />
    <meta property="og:url" content="https://www.worldmonitor.app/dashboard" />
    <meta property="og:image" content="https://www.worldmonitor.app/favico/og-image.png" />
    <meta name="twitter:url" content="https://www.worldmonitor.app/dashboard" />
    <meta name="twitter:image" content="https://www.worldmonitor.app/favico/og-image.png" />
    <script type="application/ld+json">
    {
      "@type": "SoftwareApplication",
      "@id": "https://www.worldmonitor.app/#software",
      "url": "https://www.worldmonitor.app/",
      "screenshot": "https://www.worldmonitor.app/favico/og-image.png",
      "sameAs": ["https://github.com/koala73/worldmonitor"]
    }
    </script>
    <script type="application/ld+json">
    {
      "@type": "WebSite",
      "@id": "https://www.worldmonitor.app/#website",
      "url": "https://www.worldmonitor.app/",
      "potentialAction": {
        "@type": "SearchAction",
        "target": {
          "@type": "EntryPoint",
          "urlTemplate": "https://www.worldmonitor.app/dashboard?q={search_term_string}"
        }
      }
    }
    </script>
    <link rel="preconnect" href="https://api.worldmonitor.app" crossorigin="use-credentials">
    <link rel="preconnect" href="https://maps.worldmonitor.app" crossorigin>
  </head>
  <body>
    <p>the canonical surface at www.worldmonitor.app/dashboard for humans and crawlers alike.</p>
  </body>
</html>`;

describe('rewriteEntryLinks', () => {
  it('returns production HTML unchanged', () => {
    const resolved = resolveSiteOrigin(undefined);
    assert.equal(rewriteEntryLinks(DASHBOARD_HEAD, resolved), DASHBOARD_HEAD);
  });

  it('makes every entry link root-relative and drops cloud preconnects in relative mode', () => {
    const out = rewriteEntryLinks(DASHBOARD_HEAD, resolveSiteOrigin(''));

    assert.doesNotMatch(out, /www\.worldmonitor\.app/);
    assert.doesNotMatch(out, /api\.worldmonitor\.app/);
    assert.doesNotMatch(out, /maps\.worldmonitor\.app/);

    assert.match(out, /<link rel="canonical" href="\/dashboard" \/>/);
    assert.match(out, /<meta property="og:url" content="\/dashboard" \/>/);
    assert.match(out, /<meta property="og:image" content="\/favico\/og-image\.png" \/>/);
    assert.match(out, /"@id": "\/#software"/);
    assert.match(out, /"url": "\/"/);
    assert.match(out, /"urlTemplate": "\/dashboard\?q=\{search_term_string\}"/);
    // SEO prose follows the same origin.
    assert.match(out, /at \/dashboard for humans and crawlers alike/);
    // Third-party sameAs entries are not World Monitor hosts and must survive.
    assert.match(out, /https:\/\/github\.com\/koala73\/worldmonitor/);
  });

  it('rewrites entry links to a fixed custom origin', () => {
    const out = rewriteEntryLinks(DASHBOARD_HEAD, resolveSiteOrigin('https://monitor.example.com'));

    assert.doesNotMatch(out, /www\.worldmonitor\.app/);
    assert.doesNotMatch(out, /api\.worldmonitor\.app/);
    assert.doesNotMatch(out, /maps\.worldmonitor\.app/);

    assert.match(out, /<link rel="canonical" href="https:\/\/monitor\.example\.com\/dashboard" \/>/);
    assert.match(out, /"@id": "https:\/\/monitor\.example\.com\/#software"/);
    assert.match(out, /"urlTemplate": "https:\/\/monitor\.example\.com\/dashboard\?q=\{search_term_string\}"/);
    assert.match(out, /at https:\/\/monitor\.example\.com\/dashboard for humans and crawlers alike/);
  });

  it('drops cloud preconnects even when attributes are reordered', () => {
    const reordered = [
      '<link href="https://api.worldmonitor.app" crossorigin="use-credentials" rel="preconnect">',
      '<link crossorigin rel="preconnect" href="https://maps.worldmonitor.app">',
    ].join('\n');
    const out = rewriteEntryLinks(reordered, resolveSiteOrigin(''));
    assert.doesNotMatch(out, /api\.worldmonitor\.app/);
    assert.doesNotMatch(out, /maps\.worldmonitor\.app/);
  });
});
