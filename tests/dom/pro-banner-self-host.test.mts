/**
 * DO-677 P1-2 (TO independent verification) — self-hosted builds must never
 * mount the ProBanner: "Upgrade to Pro →" points at the upstream /pro pricing
 * page and leaks self-host traffic to worldmonitor.app (acceptance criterion
 * R1: dead CTAs disappear or are correctly guided).
 *
 * Covers the branch GO's PR #26 added to showProBanner but left untested:
 *   - no banner element is mounted on a self-host build, even after auth and
 *     entitlement settle and timers run (no deferred mount path);
 *   - a pre-paint CLS reservation (`wm-pro-banner-reserved`) made before
 *     showProBanner runs is cleared, not left stuck on <html>.
 *
 * Style mirrors tests/dom/pro-banner-premium-stability.test.mts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Session = import('@/services/auth-state').AuthSession;

// Signed-out settled session: decideProBannerMount resolves to 'mount' here,
// so only the isSelfHosted() short-circuit stands between this visitor and
// the "Upgrade to Pro →" strip (which is what PO observed on the pre-fix
// production build). A signed-in session would 'defer' and make the no-mount
// assertions vacuous.
let selfHosted = true;
const session: Session = { user: null, isPending: false };

vi.mock('@/services/analytics', () => ({ trackGateHit: vi.fn() }));
vi.mock('@/services/entitlements', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/entitlements')>();
  return {
    ...actual,
    getEntitlementState: () => null,
    isEntitled: () => false,
    onEntitlementChange: () => () => {},
  };
});
vi.mock('@/services/billing', () => ({
  getSubscription: () => null,
  onSubscriptionChange: () => () => {},
}));
vi.mock('@/services/billing-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/billing-state')>()),
  deriveBillingUxState: () => 'free',
  getReactivationHref: () => '/pro#pricing',
}));
vi.mock('@/services/auth-state', () => ({
  getAuthState: () => session,
  subscribeAuthState: (fn: (value: Session) => void) => {
    fn(session);
    return () => {};
  },
}));
vi.mock('@/services/clerk', () => ({
  getCurrentClerkUser: () => null,
  isClerkAuthEnabled: () => false,
}));
vi.mock('@/services/runtime-config', () => ({
  getSecretState: () => ({ present: false }),
}));
vi.mock('@/services/widget-store', () => ({
  isProWidgetEnabled: () => false,
  isWidgetFeatureEnabled: () => false,
}));
vi.mock('@/services/i18n', () => ({ t: (key: string) => key }));
vi.mock('@/services/self-host-key', () => ({
  isSelfHosted: () => selfHosted,
}));

let showProBanner: typeof import('@/components/ProBanner').showProBanner;

beforeAll(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  ({ showProBanner } = await import('@/components/ProBanner'));
});

afterAll(() => {
  vi.useRealTimers();
});

let container: HTMLElement;

beforeEach(() => {
  selfHosted = true;
  document.body.innerHTML = '';
  document.documentElement.classList.remove('wm-pro-banner-reserved');
  container = document.createElement('div');
  document.body.appendChild(container);
});

describe('showProBanner on a self-hosted build (DO-677 P1-2)', () => {
  it('mounts no banner element', () => {
    showProBanner(container);
    vi.advanceTimersByTime(60_000);

    expect(container.querySelector('[class*="pro-banner"], [id*="pro-banner"], a[href*="/pro"]')).toBeNull();
    expect(container.innerHTML).toBe('');
  });

  it('clears a pre-paint CLS reservation instead of leaving it stuck', () => {
    document.documentElement.classList.add('wm-pro-banner-reserved');

    showProBanner(container);

    expect(document.documentElement.classList.contains('wm-pro-banner-reserved')).toBe(false);
  });

  it('never mounts later even when a promo/timer would fire on SaaS builds', () => {
    showProBanner(container);
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);

    expect(container.innerHTML).toBe('');
    expect(document.querySelector('a[href*="/pro#pricing"], a[href*="worldmonitor.app"]')).toBeNull();
  });
});
