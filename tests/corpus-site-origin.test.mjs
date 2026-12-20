import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  appendAttribution,
  withCorpusContentAttribution,
} from '../scripts/lib/corpus-product-handoff.mjs';

const ATTRIBUTION = {
  source: 'worldmonitor-countries',
  campaign: 'uk-hub',
  destination: 'dashboard',
  placement: 'hub-cta-dashboard',
};

describe('corpus product-handoff attribution (DO-676)', () => {
  it('keeps the production absolute URL byte-for-byte', () => {
    const out = withCorpusContentAttribution(
      'https://www.worldmonitor.app',
      '/dashboard?layers=ciiChoropleth,hotspots,conflicts&timeRange=7d',
      ATTRIBUTION,
    );
    assert.equal(
      out,
      'https://www.worldmonitor.app/dashboard?layers=ciiChoropleth%2Chotspots%2Cconflicts&timeRange=7d&wm_content_source=worldmonitor-countries&wm_content_medium=owned-content&wm_content_campaign=uk-hub&wm_content_destination=dashboard&wm_content_placement=hub-cta-dashboard',
    );
  });

  it('stays root-relative on an empty base instead of throwing', () => {
    const out = withCorpusContentAttribution(
      '',
      '/dashboard?layers=ciiChoropleth,hotspots,conflicts&timeRange=7d',
      ATTRIBUTION,
    );
    assert.doesNotMatch(out, /www\.worldmonitor\.app/);
    assert.equal(
      out,
      '/dashboard?layers=ciiChoropleth%2Chotspots%2Cconflicts&timeRange=7d&wm_content_source=worldmonitor-countries&wm_content_medium=owned-content&wm_content_campaign=uk-hub&wm_content_destination=dashboard&wm_content_placement=hub-cta-dashboard',
    );
  });

  it('keeps a fragment after the query params', () => {
    assert.equal(
      withCorpusContentAttribution('', '/pro#pricing', ATTRIBUTION),
      '/pro?wm_content_source=worldmonitor-countries&wm_content_medium=owned-content&wm_content_campaign=uk-hub&wm_content_destination=dashboard&wm_content_placement=hub-cta-dashboard#pricing',
    );
  });

  it('pins attribution to a fixed custom origin', () => {
    const out = appendAttribution('/pro#pricing', 'https://monitor.example.com', {
      wm_content_source: 'worldmonitor-tools',
    });
    assert.equal(
      out,
      'https://monitor.example.com/pro?wm_content_source=worldmonitor-tools#pricing',
    );
  });
});
