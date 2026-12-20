import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  VARIANT_SWITCHER_DASHBOARD_URLS,
  isLocalDevHost,
  isProductionWebHost,
  variantSwitcherHref,
} from '../src/config/variant-switcher.ts';

describe('isProductionWebHost', () => {
  it('accepts only the apex production host and its subdomains', () => {
    assert.equal(isProductionWebHost('worldmonitor.app'), true);
    assert.equal(isProductionWebHost('www.worldmonitor.app'), true);
    assert.equal(isProductionWebHost('tech.worldmonitor.app'), true);
    assert.equal(isProductionWebHost('finance.worldmonitor.app'), true);
  });

  it('rejects self-hosted, loopback and lookalike hosts', () => {
    assert.equal(isProductionWebHost('192.168.144.131'), false);
    assert.equal(isProductionWebHost('worldmonitor.n.cofire.cn'), false);
    assert.equal(isProductionWebHost('localhost'), false);
    assert.equal(isProductionWebHost('127.0.0.1'), false);
    assert.equal(isProductionWebHost('notworldmonitor.app'), false);
    assert.equal(isProductionWebHost('evilworldmonitor.app.example'), false);
    assert.equal(isProductionWebHost(undefined), false);
  });
});

describe('isLocalDevHost', () => {
  it('recognises loopback dev hosts only', () => {
    assert.equal(isLocalDevHost('localhost'), true);
    assert.equal(isLocalDevHost('127.0.0.1'), true);
    assert.equal(isLocalDevHost('worldmonitor.n.cofire.cn'), false);
    assert.equal(isLocalDevHost('tech.worldmonitor.app'), false);
    assert.equal(isLocalDevHost(undefined), false);
  });
});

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
