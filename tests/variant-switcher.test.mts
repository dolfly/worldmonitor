import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  VARIANT_SWITCHER_DASHBOARD_URLS,
  variantSwitcherHref,
} from '../src/config/variant-switcher.ts';

describe('variantSwitcherHref', () => {
  it('returns the absolute production URL when served from a hosted host and switching variants', () => {
    assert.equal(
      variantSwitcherHref('tech', 'full', true),
      VARIANT_SWITCHER_DASHBOARD_URLS.tech,
    );
  });

  it('stays in-page (#) for the variant the dashboard is already showing', () => {
    assert.equal(variantSwitcherHref('full', 'full', true), '#');
  });

  it('stays in-page (#) on self-hosted, desktop and localhost installs', () => {
    // A non-production host has no <variant>.worldmonitor.app subdomains; an
    // absolute link here would navigate the dashboard away to the upstream
    // production site.
    for (const current of ['full', 'tech', 'finance', 'commodity', 'energy', 'happy']) {
      assert.equal(variantSwitcherHref('tech', current, false), '#');
      assert.equal(variantSwitcherHref('finance', current, false), '#');
      assert.equal(variantSwitcherHref('full', current, false), '#');
    }
  });

  it('keeps every production variant URL absolute against its own subdomain', () => {
    assert.equal(VARIANT_SWITCHER_DASHBOARD_URLS.full, 'https://www.worldmonitor.app/dashboard');
    assert.equal(VARIANT_SWITCHER_DASHBOARD_URLS.tech, 'https://tech.worldmonitor.app/dashboard');
    assert.equal(VARIANT_SWITCHER_DASHBOARD_URLS.finance, 'https://finance.worldmonitor.app/dashboard');
    assert.equal(VARIANT_SWITCHER_DASHBOARD_URLS.commodity, 'https://commodity.worldmonitor.app/dashboard');
    assert.equal(VARIANT_SWITCHER_DASHBOARD_URLS.energy, 'https://energy.worldmonitor.app/dashboard');
    assert.equal(VARIANT_SWITCHER_DASHBOARD_URLS.happy, 'https://happy.worldmonitor.app/dashboard');
  });
});
