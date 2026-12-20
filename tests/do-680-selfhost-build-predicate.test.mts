/**
 * DO-680 (TO independent verification) — full-chain self-host build tests.
 *
 * The developer's suites cover the gate RESOLVERS with the self-host inputs
 * fed in by hand, and `isSelfHostedBuild()` as a pure function. What that
 * does not exercise is the actual wiring: on the fork's real self-host image
 * (`VITE_SITE_ORIGIN=""`) the `isSelfHosted()` build predicate itself must
 * flip `getPanelGateReason` from ANONYMOUS to SELF_HOST_KEY — otherwise the
 * dead sign-in CTA is still served.
 *
 * Here the real panel-gating / widget-store / self-host-key modules are
 * bundled TWICE with esbuild — once with
 * `define: { 'import.meta.env.VITE_SITE_ORIGIN': '""' }` (the fork image,
 * see .github/workflows/docker-publish-self-hosted.yml) and once with
 * `import.meta.env` empty (the hosted upstream build) — and the observable
 * gate decisions are asserted end to end:
 *
 *   self-host build, no key  → SELF_HOST_KEY reason (guided to Settings)
 *   self-host build + unlock-all verdict → premium access, grant
 *     'self_host_unlock_all', gate reason NONE
 *   hosted build, no key     → ANONYMOUS (unchanged upstream behavior)
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { build } from 'esbuild';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

type Gating = typeof import('../src/services/panel-gating.ts')
  & typeof import('../src/services/widget-store.ts')
  & typeof import('../src/services/self-host-key.ts');

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const REPO = resolve(import.meta.dirname, '..');

const STUBS = new Map<string, string>([
  ['@/utils', `
    export function loadFromStorage(_key, fallback) { return fallback; }
    export function saveToStorage() {}
  `],
  ['@/utils/safe-storage', `export function safeStorageGet() { return null; }`],
  ['@/utils/panel-storage', `export function clearPanelSpanEntry() {} export function clearPanelColSpanEntry() {}`],
  ['@/utils/widget-sanitizer', `export function sanitizeWidgetHtml(html) { return html; }`],
  ['@/services/auth-state', `
    export function getAuthState() { return { user: null, isPending: false }; }
  `],
  ['@/services/entitlements', `
    export function isEntitled() { return false; }
    export function getEntitlementState() { return null; }
  `],
  ['@/services/browser-key-session', `
    export function clearBrowserKeySession() { return Promise.resolve(true); }
    export function migrateLegacyKeysToHttpOnlySession() { return Promise.resolve({ ok: true }); }
    export function readLegacySessionKey() { return ''; }
    export function readBrowserKeySessionStatus() { return Promise.resolve(null); }
  `],
  ['@/services/runtime-config', `
    export function getSecretState() { return { present: false, valid: false, source: 'missing' }; }
    export function getRuntimeConfigSnapshot() { return { secrets: {}, featureToggles: {} }; }
  `],
  ['@/services/runtime', `export function isDesktopRuntime() { return false; }`],
  ['./runtime', `export function isDesktopRuntime() { return false; }`],
  ['@/config/desktop-runtime', `export function isDesktopRuntime() { return false; } export function hasExplicitDesktopSignals() { return false; }`],
  ['./variant', `export const SITE_VARIANT = 'full';`],
  ['@/services/clerk', `export async function getClerkToken() { return null; } export function getCurrentClerkUser() { return null; }`],
  ['@/bootstrap/sentry-defer', `export function enqueueSentryCall() {}`],
  ['./billing', `
    export function getSubscription() { return null; }
    export function openBillingPortal() {}
    export function prereserveBillingPortalTab() { return null; }
  `],
  ['./billing-state', `
    export function deriveBillingUxState() { return null; }
    export function getBillingGateOverride() { return null; }
    export function getReactivationHref() { return '/pro'; }
  `],
  ['./entitlements', `export function getEntitlementState() { return null; }`],
  ['./external-navigation', `export function openExternalUrl() { return Promise.resolve(true); }`],
  ['./runtime-config', `
    export function getSecretState() { return { present: false, valid: false, source: 'missing' }; }
  `],
]);

async function loadGating(define: Record<string, string>): Promise<Gating> {
  const tempDir = mkdtempSync(join(tmpdir(), 'wm-do680-gating-'));
  const outfile = join(tempDir, 'gating.bundle.mjs');
  const entry = `
    export * from '@/services/panel-gating';
    export * from '@/services/widget-store';
    export * from '@/services/self-host-key';
  `;
  const result = await build({
    stdin: { contents: entry, resolveDir: REPO, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    tsconfig: join(REPO, 'tsconfig.json'),
    define,
    plugins: [{
      name: 'gating-stubs',
      setup(api) {
        api.onResolve({ filter: /.*/ }, (args) => {
          if (args.path === './widget-store') return null;
          if (!STUBS.has(args.path)) return null;
          return { path: args.path, namespace: 'stub' };
        });
        api.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
          contents: STUBS.get(args.path) ?? '',
          loader: 'js',
        }));
      },
    }],
  });
  writeFileSync(outfile, result.outputFiles[0]!.text, 'utf8');
  const mod = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}-${Math.random()}`);
  rmSync(tempDir, { recursive: true, force: true });
  return mod as Gating;
}

function verdict(status: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ enabled: true, status, stale: false, verifiedAt: NOW, ...extra }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

/** The fork self-host image: VITE_SITE_ORIGIN="" (docker-publish-self-hosted.yml). */
let selfHost: Gating;
/** The hosted upstream build: VITE_SITE_ORIGIN unset. */
let hosted: Gating;

function installRoute(g: Gating, replies: Array<Response | Error>): void {
  const queue = [...replies];
  const fakeFetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/api/selfhost-key')) {
      const next = queue.shift();
      if (!next) throw new Error('unexpected /api/selfhost-key call');
      if (next instanceof Error) throw next;
      return next;
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  g._resetSelfHostKeyForTests({
    fetch: fakeFetch,
    now: () => NOW,
    setInterval: () => 1,
    clearInterval: () => {},
    canRun: () => true,
  });
}

describe('DO-680 R1/R4 — the build predicate itself flips the gates', () => {
  beforeEach(async () => {
    selfHost ??= await loadGating({ 'import.meta.env.VITE_SITE_ORIGIN': '""' });
    hosted ??= await loadGating({ 'import.meta.env': '{}' });
  });

  afterEach(() => {
    selfHost._resetSelfHostKeyForTests({ canRun: () => false });
    hosted._resetSelfHostKeyForTests({ canRun: () => false });
  });

  it('the two bundles really differ: isSelfHosted() follows VITE_SITE_ORIGIN', () => {
    assert.equal(selfHost.isSelfHosted(), true, 'VITE_SITE_ORIGIN="" bundle reads self-hosted');
    assert.equal(hosted.isSelfHosted(), false, 'unset VITE_SITE_ORIGIN bundle reads hosted');
  });

  it('self-host build with no key gates as SELF_HOST_KEY, not the dead ANONYMOUS sign-in', async () => {
    installRoute(selfHost, [verdict('none')]);
    selfHost.startSelfHostKeyService();
    await settle();

    const reason = selfHost.getPanelGateReason({ user: null, isPending: false }, true);
    assert.equal(reason, selfHost.PanelGateReason.SELF_HOST_KEY);
    assert.equal(selfHost.hasPremiumAccess(), false);
    assert.equal(selfHost.isProUser(), false);
  });

  it('hosted build with no key still gates as ANONYMOUS (upstream behavior unchanged)', async () => {
    installRoute(hosted, [new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })]);
    hosted.startSelfHostKeyService();
    await settle();

    const reason = hosted.getPanelGateReason({ user: null, isPending: false }, true);
    assert.equal(reason, hosted.PanelGateReason.ANONYMOUS);
  });

  it('self-host build + SELFHOST_UNLOCK_ALL verdict → premium access reported as self_host_unlock_all (R4)', async () => {
    installRoute(selfHost, [verdict('none', { unlockAll: true })]);
    selfHost.startSelfHostKeyService();
    await settle();

    assert.equal(selfHost.readPremiumAccessGrant(), 'self_host_unlock_all');
    assert.equal(selfHost.hasPremiumAccess(), true);
    assert.equal(selfHost.isProUser(), true);
    assert.equal(selfHost.getPanelGateReason({ user: null, isPending: false }, true), selfHost.PanelGateReason.NONE);
  });

  it('self-host build + active pro_business desktop key → premium access reported as self_host_key (R2/R3 input)', async () => {
    installRoute(selfHost, [verdict('active', { planFamily: 'pro_business' })]);
    selfHost.startSelfHostKeyService();
    await settle();

    assert.equal(selfHost.readPremiumAccessGrant(), 'self_host_key');
    assert.equal(selfHost.getSelfHostKeyPlanFamily(), 'pro_business');
    assert.equal(selfHost.getPanelGateReason({ user: null, isPending: false }, true), selfHost.PanelGateReason.NONE);
  });

  it('unlock-all stays off when the sidecar never sends it (default closed)', async () => {
    installRoute(selfHost, [verdict('none')]);
    selfHost.startSelfHostKeyService();
    await settle();

    assert.equal(selfHost.isSelfHostUnlockAll(), false);
    assert.equal(selfHost.hasPremiumAccess(), false);
  });
});
