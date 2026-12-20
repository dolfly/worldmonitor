/**
 * DO-681 R6 — TO independent verification: REAL self-host-key wiring.
 *
 * The dev-delivered tests inject `selfHostProUnlocked` / `_setSelfHostProGetterForTests`
 * to bypass the predicate. These tests deliberately do NOT: they drive the real
 * `self-host-key` service state machine with a scripted fetch and assert the
 * downstream behaviour of the real `isSelfHostProUnlocked()` composition
 * (`isSelfHostKeyUnlocked() || isSelfHostUnlockAll()`).
 *
 * Coverage beyond the dev tests:
 *  1. hosted (route 404) behaviour is unchanged — countries stay capped at
 *     FREE_TIER_FOLLOW_LIMIT, beats at FREE_TIER_BEAT_LIMIT.
 *  2. desktop-key `active` verdict lifts both caps through the real chain and
 *     the follows are actually persisted to localStorage.
 *  3. operator unlock-all verdict (no key) lifts both caps via the second leg
 *     of the composition (isSelfHostKeyUnlocked() stays false).
 *  4. fail-closed: once the 24h verdict grace expires the caps re-apply.
 *  5. priority: the unlock short-circuits the signed-in 'loading' state.
 *
 * Runner: node:test via `node --import tsx --test tests/do-681-selfhost-followed-integration.test.mts`.
 */

import { describe, it, before, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';

// ---------------------------------------------------------------------------
// Browser-global stubs (localStorage + window), installed before the imports.
// ---------------------------------------------------------------------------

class MemoryStorage {
  store = new Map<string, string>();
  getItem(key: string) {
    return this.store.has(key) ? this.store.get(key)! : null;
  }
  setItem(key: string, value: string) {
    this.store.set(key, String(value));
  }
  removeItem(key: string) {
    this.store.delete(key);
  }
  clear() {
    this.store.clear();
  }
}

class FakeWindow extends EventTarget {}

const _localStorage = new MemoryStorage();

before(() => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: _localStorage });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new FakeWindow() });
  if (typeof globalThis.CustomEvent === 'undefined') {
    globalThis.CustomEvent = class extends Event {
      detail: unknown;
      constructor(type: string, init: { detail?: unknown } = {}) {
        super(type);
        this.detail = init.detail;
      }
    } as typeof CustomEvent;
  }
});

after(() => {
  delete (globalThis as Record<string, unknown>).localStorage;
  delete (globalThis as Record<string, unknown>).window;
});

// ---------------------------------------------------------------------------
// Imports (after globals are stubbed)
// ---------------------------------------------------------------------------

const keySvc = await import('../src/services/self-host-key.ts');
const countries = await import('../src/services/followed-countries.ts');
const beats = await import('../src/services/followed-beats.ts');

const {
  SELF_HOST_KEY_GRACE_MS,
  _resetSelfHostKeyForTests,
  isSelfHostKeyUnlocked,
  isSelfHostUnlockAll,
  isSelfHostProUnlocked,
  startSelfHostKeyService,
} = keySvc;

const {
  addCountry,
  getFollowed,
  serviceEntitlementState,
  FREE_TIER_FOLLOW_LIMIT,
  FOLLOWED_COUNTRIES_STORAGE_KEY,
  _setDepsForTests,
  _resetStateForTests,
} = countries;

const {
  addBeat,
  getAnonymousFollowedBeats,
  FOLLOWED_BEATS_STORAGE_KEY,
  _setSelfHostProGetterForTests,
} = beats;

// ---------------------------------------------------------------------------
// Scripted-fetch harness for the real self-host-key service (mirrors
// tests/self-host-key.test.mts).
// ---------------------------------------------------------------------------

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

type Reply = Response | Error;

interface Harness {
  calls: Array<{ url: string; init: RequestInit | undefined }>;
  replies: Reply[];
  clock: { now: number };
  intervals: Array<{ fn: () => void; ms: number }>;
}

let h: Harness;

function verdict(status: string, extra: Record<string, unknown> = {}, httpStatus = 200): Response {
  return new Response(
    JSON.stringify({ enabled: status !== 'disabled', status, stale: false, verifiedAt: h.clock.now, ...extra }),
    { status: httpStatus, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } },
  );
}

function notFound(): Response {
  return new Response(JSON.stringify({ error: { code: 'not_found' } }), { status: 404 });
}

function install(): Harness {
  const harness: Harness = { calls: [], replies: [], clock: { now: NOW }, intervals: [] };
  _resetSelfHostKeyForTests({
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      harness.calls.push({ url: String(input), init });
      const next = harness.replies.shift();
      if (next === undefined) throw new Error('unexpected fetch');
      if (next instanceof Error) throw next;
      return next;
    }) as typeof fetch,
    now: () => harness.clock.now,
    setInterval: ((fn: () => void, ms: number) => {
      harness.intervals.push({ fn, ms });
      return harness.intervals.length;
    }) as unknown as typeof setInterval,
    clearInterval: (() => {}) as unknown as typeof clearInterval,
    canRun: () => true,
  });
  return harness;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

async function bootWith(reply: Reply): Promise<void> {
  h.replies.push(reply);
  startSelfHostKeyService();
  await settle();
}

/** Anonymous deps for the countries service — selfHostProUnlocked is
 *  intentionally NOT injected, so the real predicate runs. */
function setAnonymousCountries(): void {
  _setDepsForTests({
    getCurrentClerkUser: () => null,
    getEntitlementState: () => null,
    hasTier: () => false,
    featureFlagEnabled: true,
    convexClient: null,
    convexApi: null,
    waitForConvexAuth: null,
  });
}

function storedCountries(): string[] {
  const raw = _localStorage.getItem(FOLLOWED_COUNTRIES_STORAGE_KEY);
  return raw ? (JSON.parse(raw) as { countries: string[] }).countries : [];
}

function storedBeats(): string[] {
  const raw = _localStorage.getItem(FOLLOWED_BEATS_STORAGE_KEY);
  return raw ? (JSON.parse(raw) as { beats: string[] }).beats : [];
}

beforeEach(() => {
  _localStorage.clear();
  h = install();
  _resetStateForTests();
  setAnonymousCountries();
  _setSelfHostProGetterForTests(null); // restore the real getter
});

afterEach(() => {
  _resetStateForTests();
  _setSelfHostProGetterForTests(null);
  _resetSelfHostKeyForTests({ canRun: () => false });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DO-681 R6 — hosted behaviour unchanged (route 404)', () => {
  it('404 self-host route: predicate false, countries capped at 3, beats at 1', async () => {
    await bootWith(notFound());

    assert.equal(isSelfHostProUnlocked(), false);
    assert.equal(serviceEntitlementState(), 'free');

    for (const c of ['US', 'GB', 'FR']) {
      assert.deepEqual(await addCountry(c), { ok: true }, `add ${c}`);
    }
    const fourth = await addCountry('JP');
    assert.equal(fourth.ok, false);
    assert.equal(fourth.ok === false && fourth.reason, 'FREE_CAP');
    assert.equal(fourth.ok === false && fourth.limit, FREE_TIER_FOLLOW_LIMIT);
    assert.deepEqual(storedCountries(), ['US', 'GB', 'FR']);

    assert.deepEqual((await addBeat('energy')).ok, true);
    const second = await addBeat('shipping');
    assert.equal(second.ok, false);
    assert.equal(second.ok === false && second.reason, 'FREE_CAP');
    assert.equal(second.ok === false && second.limit, 1);
    assert.deepEqual(storedBeats(), ['energy']);
  });
});

describe('DO-681 R6 — desktop-key active verdict lifts caps (real chain)', () => {
  it('active verdict: real predicate true, 5 countries + 6 beats persist to localStorage', async () => {
    await bootWith(verdict('active', { planFamily: 'pro' }));

    assert.equal(isSelfHostKeyUnlocked(), true, 'key leg unlocked');
    assert.equal(isSelfHostProUnlocked(), true);
    // Real default getter chain — no injection anywhere in this test.
    assert.equal(serviceEntitlementState(), 'pro');

    for (const c of ['US', 'GB', 'FR', 'DE', 'JP']) {
      assert.deepEqual(await addCountry(c), { ok: true }, `add ${c}`);
    }
    assert.equal(getFollowed().length, 5);
    assert.deepEqual(storedCountries(), ['US', 'GB', 'FR', 'DE', 'JP'], 'persisted to localStorage');

    for (const b of ['energy', 'shipping', 'commodities', 'conflict', 'cyber', 'macro']) {
      const r = await addBeat(b);
      assert.equal(r.ok, true, `add ${b}`);
    }
    assert.equal(getAnonymousFollowedBeats().length, 6);
    assert.deepEqual(storedBeats(), ['energy', 'shipping', 'commodities', 'conflict', 'cyber', 'macro']);
  });
});

describe('DO-681 R6 — operator unlock-all lifts caps without a key', () => {
  it("status 'none' + unlockAll: only the unlock-all leg is true, caps lifted", async () => {
    await bootWith(verdict('none', { unlockAll: true }));

    assert.equal(isSelfHostKeyUnlocked(), false, 'no desktop key stored');
    assert.equal(isSelfHostUnlockAll(), true);
    assert.equal(isSelfHostProUnlocked(), true);
    assert.equal(serviceEntitlementState(), 'pro');

    for (const c of ['US', 'GB', 'FR', 'DE']) {
      assert.deepEqual(await addCountry(c), { ok: true }, `add ${c}`);
    }
    assert.equal(storedCountries().length, 4);

    assert.equal((await addBeat('energy')).ok, true);
    assert.equal((await addBeat('shipping')).ok, true, 'second beat proves the free cap of 1 is lifted');
    assert.equal(storedBeats().length, 2);
  });
});

describe('DO-681 R6 — fail-closed on verdict grace expiry', () => {
  it('active verdict older than the 24h grace re-applies the free caps', async () => {
    await bootWith(verdict('active', { planFamily: 'pro' }));
    assert.equal(isSelfHostProUnlocked(), true);
    assert.equal(serviceEntitlementState(), 'pro');

    // Cloud stops answering; the captured poll interval never fires, and the
    // last fresh verdict ages past the client-side grace bound.
    h.clock.now += SELF_HOST_KEY_GRACE_MS + 1;

    assert.equal(isSelfHostKeyUnlocked(), false, 'stale verdict is no longer evidence');
    assert.equal(isSelfHostProUnlocked(), false);
    assert.equal(serviceEntitlementState(), 'free');

    for (const c of ['US', 'GB', 'FR']) {
      assert.deepEqual(await addCountry(c), { ok: true }, `add ${c}`);
    }
    const fourth = await addCountry('JP');
    assert.equal(fourth.ok, false);
    assert.equal(fourth.ok === false && fourth.reason, 'FREE_CAP');
  });
});

describe('DO-681 R6 — unlock priority over the signed-in loading state', () => {
  it("unlock short-circuits 'loading'; without unlock a loading entitlement still blocks", async () => {
    _setDepsForTests({
      getCurrentClerkUser: () => ({ id: 'user_loading' }),
      getEntitlementState: () => null, // entitlement still loading
    });

    // Contrast first: before any self-host answer the signed-in user whose
    // entitlement has not loaded yet reports 'loading' (pre-existing rule).
    assert.equal(isSelfHostProUnlocked(), false);
    assert.equal(serviceEntitlementState(), 'loading');

    // Self-host unlock takes priority over the loading state.
    await bootWith(verdict('active', { planFamily: 'pro' }));
    assert.equal(serviceEntitlementState(), 'pro');
  });
});
