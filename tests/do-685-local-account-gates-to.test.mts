/**
 * TO independent gate-chain verification for DO-685 (P2 R10), AC2:
 * "本地权益生效：tab 上限 / 导出 / 面板解锁按本地 plan".
 *
 * Pure-function level: drives the real resolvers the UI gates consume
 * (src/services/gates/export-resolver.ts) with selfHostAccountPlanFamily
 * injected, and checks the precedence matrix against the account arm, the
 * existing self-host key arm, and the hosted entitlement chain. The
 * developer's own export-gate/tab-cap suites got one local-account case
 * each; this file maps the whole interaction matrix.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveExportLock,
  resolveAvailableExportFormats,
  resolveTabCap,
  SUPPORTED_EXPORT_FORMATS,
  FREE_TAB_CAP,
  type ExportGateInputs,
  type SelfHostKeyPlanFamily,
} from '@/services/gates/export-resolver';

const FREE_FEATURES = { tier: 0, dataExport: false, maxDashboards: 3 };
const PRO_FEATURES = { tier: 1, dataExport: false, maxDashboards: 10 };
const PRO_BUSINESS_FEATURES = { tier: 1, dataExport: true, maxDashboards: 25 };
const ENTERPRISE_FEATURES = { tier: 3, dataExport: true, maxDashboards: -1 };

function inputs(overrides: Partial<ExportGateInputs> = {}): ExportGateInputs {
  return {
    gateActive: true,
    desktopKeyPresent: false,
    selfHosted: true,
    selfHostUnlockAll: false,
    selfHostKeyPlanFamily: null,
    selfHostAccountPlanFamily: null,
    authPending: false,
    signedIn: true,
    features: FREE_FEATURES,
    billingState: 'free',
    ...overrides,
  };
}

const ACCOUNT_PLANS: (SelfHostKeyPlanFamily | null)[] = [null, 'pro', 'pro_business', 'enterprise'];

// ── Export gate ─────────────────────────────────────────────────────────────

describe('DO-685 AC2 export lock × local account plan', () => {
  it('account pro does NOT unlock export (pro_business feature)', () => {
    assert.equal(resolveExportLock(inputs({ selfHostAccountPlanFamily: 'pro' })), 'self_host_upgrade');
  });

  it('account pro_business unlocks export', () => {
    assert.equal(resolveExportLock(inputs({ selfHostAccountPlanFamily: 'pro_business' })), null);
  });

  it('account enterprise unlocks export', () => {
    assert.equal(resolveExportLock(inputs({ selfHostAccountPlanFamily: 'enterprise' })), null);
  });

  it('no account on self-host still locks a known-free session (no regression)', () => {
    const reason = resolveExportLock(inputs({ selfHostAccountPlanFamily: null }));
    assert.notEqual(reason, null);
  });

  it('self-host key pro_business still unlocks with no account (key arm intact)', () => {
    assert.equal(resolveExportLock(inputs({ selfHostKeyPlanFamily: 'pro_business' })), null);
  });

  it('hosted cloud pro_business still unlocks (AC3 hosted unchanged)', () => {
    assert.equal(resolveExportLock(inputs({
      selfHosted: false,
      features: PRO_BUSINESS_FEATURES,
    })), null);
  });

  it('hosted cloud pro still locks export (AC3: no leak from the account arm)', () => {
    assert.equal(resolveExportLock(inputs({
      selfHosted: false,
      features: PRO_FEATURES,
    })), 'free_tier');
  });

  it('unlocked account exposes every export format; pro account exposes none', () => {
    assert.deepEqual(
      resolveAvailableExportFormats(inputs({ selfHostAccountPlanFamily: 'enterprise' })),
      [...SUPPORTED_EXPORT_FORMATS],
    );
    assert.deepEqual(
      resolveAvailableExportFormats(inputs({ selfHostAccountPlanFamily: 'pro' })),
      [],
    );
  });

  it('unlock-all still short-circuits every plan source', () => {
    for (const account of ACCOUNT_PLANS) {
      assert.equal(
        resolveExportLock(inputs({ selfHostUnlockAll: true, selfHostAccountPlanFamily: account })),
        null,
        `unlockAll with account=${account}`,
      );
    }
  });
});

// ── Tab cap ─────────────────────────────────────────────────────────────────

describe('DO-685 AC2 tab cap × local account plan', () => {
  it('account pro: allowed below 10, denied at 10 with self_host_upgrade', () => {
    const input = inputs({ selfHostAccountPlanFamily: 'pro' });
    assert.deepEqual(resolveTabCap(input, 9), { allowed: true, cap: 10, pendingActivation: false });
    assert.deepEqual(resolveTabCap(input, 10), { allowed: false, cap: 10, reason: 'self_host_upgrade' });
  });

  it('account pro_business: allowed below 25, denied at 25', () => {
    const input = inputs({ selfHostAccountPlanFamily: 'pro_business' });
    assert.deepEqual(resolveTabCap(input, 24), { allowed: true, cap: 25, pendingActivation: false });
    assert.deepEqual(resolveTabCap(input, 25), { allowed: false, cap: 25, reason: 'self_host_upgrade' });
  });

  it('account enterprise: uncapped', () => {
    assert.deepEqual(resolveTabCap(inputs({ selfHostAccountPlanFamily: 'enterprise' }), 999), {
      allowed: true, cap: null, pendingActivation: false,
    });
  });

  it('no account on self-host: signed-out visitor capped at FREE_TAB_CAP', () => {
    const input = inputs({ selfHostAccountPlanFamily: null, signedIn: false, features: null });
    assert.deepEqual(resolveTabCap(input, FREE_TAB_CAP), {
      allowed: false, cap: FREE_TAB_CAP, reason: 'self_host_key',
    });
  });

  it('precedence: selfHostUnlockAll beats every account plan', () => {
    for (const account of ACCOUNT_PLANS) {
      assert.deepEqual(
        resolveTabCap(inputs({ selfHostUnlockAll: true, selfHostAccountPlanFamily: account }), 999),
        { allowed: true, cap: null, pendingActivation: false },
        `unlockAll with account=${account}`,
      );
    }
  });

  it('precedence: key plan wins over account plan (key arm evaluated first)', () => {
    assert.deepEqual(
      resolveTabCap(inputs({ selfHostKeyPlanFamily: 'pro', selfHostAccountPlanFamily: 'enterprise' }), 10),
      { allowed: false, cap: 10, reason: 'self_host_upgrade' },
    );
    assert.deepEqual(
      resolveTabCap(inputs({ selfHostKeyPlanFamily: 'enterprise', selfHostAccountPlanFamily: 'pro' }), 999),
      { allowed: true, cap: null, pendingActivation: false },
    );
  });

  it('hosted cloud snapshots unchanged (AC3): pro 10, pro_business 25, enterprise uncapped', () => {
    const hosted = (features: ExportGateInputs['features']) => inputs({ selfHosted: false, features });
    assert.deepEqual(resolveTabCap(hosted(PRO_FEATURES), 10), {
      allowed: false, cap: 10, reason: 'free_tier',
    });
    assert.deepEqual(resolveTabCap(hosted(PRO_BUSINESS_FEATURES), 25), {
      allowed: false, cap: 25, reason: 'free_tier',
    });
    assert.deepEqual(resolveTabCap(hosted(ENTERPRISE_FEATURES), 999), {
      allowed: true, cap: null, pendingActivation: false,
    });
  });

  it('null snapshot never caps (affirmative-denial contract holds with account arm present)', () => {
    assert.deepEqual(resolveTabCap(inputs({ features: null }), 999), {
      allowed: true, cap: null, pendingActivation: false,
    });
  });
});

// ── Panel gate (source-level contract) ──────────────────────────────────────
// panel gating consumes hasPremiumAccess() in src/services/access.ts (async,
// Convex-backed) — the developer's panel-gating.test.mts covers the
// local_account arm returning true; here we pin the arm's shape at source
// level so a regression that drops the docker-mode guard fails a test.

describe('DO-685 AC2/AC3 panel gate wiring (source contract)', () => {
  it('hasPremiumAccess local_account arm: premium only via unlock plans, self-host only', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const gating = readFileSync(resolve(process.cwd(), 'src/services/panel-gating.ts'), 'utf8');
    assert.match(
      gating,
      /if \(isLocalAccountUnlocked\(\)\) return 'local_account';/,
      'readPremiumAccessGrant must union the local_account arm',
    );
    const svc = readFileSync(resolve(process.cwd(), 'src/services/local-account.ts'), 'utf8');
    assert.match(
      svc,
      /canRun: \(\) =>[\s\S]{0,120}?isSelfHosted\(\)/,
      'the account route is only contacted in self-hosted (docker) mode',
    );
    assert.match(
      svc,
      /UNLOCK_PLAN_FAMILIES\.has\(account\.plan\)/,
      'a free local account must not unlock premium',
    );
  });

  it('cloud path never sees the wm-account cookie (AC3 hosted unchanged)', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const keySrc = readFileSync(resolve(process.cwd(), 'api/_api-key.js'), 'utf8');
    assert.ok(!keySrc.includes('wm-account'), 'cloud proxy must not read wm-account');
    const sidecarSrc = readFileSync(resolve(process.cwd(), 'src-tauri/sidecar/local-api-server.mjs'), 'utf8');
    const whitelist = sidecarSrc.match(/CLOUD_SESSION_COOKIES = new Set\(\[([\s\S]*?)\]\)/);
    assert.ok(whitelist, 'sidecar cloud-cookie whitelist exists');
    assert.ok(!whitelist![1].includes('wm-account'), 'wm-account must not be cloud-forwarded');
  });
});
