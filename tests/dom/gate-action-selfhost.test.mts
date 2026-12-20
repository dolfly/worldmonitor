/**
 * DO-680 (TO independent verification) — behavioral coverage for the two NEW
 * gate reasons the self-host convergence added to `resolveGateAction`:
 *
 *   - SELF_HOST_KEY ("self-hosted, no desktop key") must guide the visitor to
 *     Settings' desktop-key entry — it must NOT open the Clerk auth modal,
 *     which is a dead CTA on a build without Clerk (acceptance criterion:
 *     "Sign In / Upgrade 死 CTA 消失或被正确引导").
 *   - SELF_HOST_UPGRADE ("self-host key is Pro but the takeaway needs Pro
 *     Business") must open the PUBLIC pricing page on an absolute origin —
 *     a relative href would be a dead CTA on a self-host build whose
 *     `VITE_SITE_ORIGIN` is "" (relative entry-link mode).
 *
 * Style mirrors tests/dom/gate-action.test.mts: the returned callback is
 * INVOKED and the observable effect is asserted.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

const getSubscription = vi.fn<() => { planKey: string } | null>(() => null);

vi.mock('@/services/billing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/billing')>()),
  getSubscription: () => getSubscription(),
}));

const { PanelGateReason, resolveGateAction } = await import('@/services/panel-gating');

const PRO_ORIGIN = 'https://worldmonitor.app';

let openSpy: MockInstance<typeof window.open>;
let openAuthModal: Mock<() => void>;
let openSelfHostSettings: Mock<() => void>;
const reservedTab = { closed: false, location: { href: '' } } as unknown as Window;

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  openAuthModal = vi.fn<() => void>();
  openSelfHostSettings = vi.fn<() => void>();
  openSpy = vi.spyOn(window, 'open').mockReturnValue(reservedTab);
  getSubscription.mockReset().mockReturnValue(null);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const act = (reason: (typeof PanelGateReason)[keyof typeof PanelGateReason]) =>
  resolveGateAction(reason, { openAuthModal, openSelfHostSettings });

describe('resolveGateAction — SELF_HOST_KEY (DO-680 R1)', () => {
  it('guides to Settings desktop-key entry instead of the dead sign-in modal', () => {
    act(PanelGateReason.SELF_HOST_KEY)();

    expect(openSelfHostSettings).toHaveBeenCalledTimes(1);
    // The dead CTAs stay dead: no Clerk modal, no navigation.
    expect(openAuthModal).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('resolving the reason performs no side effect until the callback runs', () => {
    act(PanelGateReason.SELF_HOST_KEY);

    expect(openSelfHostSettings).not.toHaveBeenCalled();
    expect(openAuthModal).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });
});

describe('resolveGateAction — SELF_HOST_UPGRADE (DO-680 R1/R3)', () => {
  it('opens the public pricing page on an ABSOLUTE origin (never a relative dead link)', async () => {
    act(PanelGateReason.SELF_HOST_UPGRADE)();

    await vi.waitFor(() => expect(openSpy).toHaveBeenCalledWith(`${PRO_ORIGIN}/pro#pricing`, '_blank'));
    const url = new URL(String(openSpy.mock.calls[0]![0]));
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toBe('worldmonitor.app');
    expect(openAuthModal).not.toHaveBeenCalled();
    expect(openSelfHostSettings).not.toHaveBeenCalled();
  });
});
