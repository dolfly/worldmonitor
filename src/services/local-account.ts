/**
 * Local account layer for self-hosted installs (DO-685 R10).
 *
 * Docker self-host has no Clerk and no Convex entitlement backend, so a
 * signed-in dashboard has no account state to gate on. The sidecar now serves
 * a minimal built-in account store (`/api/selfhost-account/*`): register/login
 * issue an HttpOnly `wm-account` cookie signed with `WM_SESSION_SECRET`, and
 * `/api/selfhost-account/me` reports the account's local plan. This service
 * reads that route and feeds the plan into the shared gates
 * (`hasPremiumAccess`, tab cap, export) exactly like a desktop key's plan
 * family does.
 *
 * On worldmonitor.app and in the desktop app the route does not exist
 * (`isSelfHosted()` is false there), so the service stays quiet — hosted
 * behaviour is unchanged. Reading the state does not start the service, so
 * code that only asks (gating) never sends a request on its own.
 */
import { isSelfHosted } from './self-host-key';

export type LocalAccountPlan = 'free' | 'pro' | 'pro_business' | 'enterprise';
/** Plans that unlock premium surfaces; mirrors the desktop-key family mapping. */
export type LocalAccountPlanFamily = 'pro' | 'pro_business' | 'enterprise';

export interface LocalAccount {
  email: string;
  plan: LocalAccountPlan;
}

export const LOCAL_ACCOUNT_ROUTE = '/api/selfhost-account/me';

export const LOCAL_ACCOUNT_REQUEST_TIMEOUT_MS = 10_000;

const UNLOCK_PLAN_FAMILIES = new Set<LocalAccountPlan>([
  'pro',
  'pro_business',
  'enterprise',
]);

interface Environment {
  fetch: typeof fetch;
  /** Whether this page may talk to the route at all. */
  canRun: () => boolean;
}

function defaultEnvironment(): Environment {
  return {
    fetch: (...args) => globalThis.fetch(...args),
    canRun: () => typeof window !== 'undefined' && typeof globalThis.fetch === 'function' && isSelfHosted(),
  };
}

let env: Environment = defaultEnvironment();
let started = false;
let account: LocalAccount | null = null;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function parseAccount(body: unknown): LocalAccount | null {
  if (!body || typeof body !== 'object') return null;
  const raw = body as Record<string, unknown>;
  const accountRaw = raw.account;
  if (!accountRaw || typeof accountRaw !== 'object') return null;
  const record = accountRaw as Record<string, unknown>;
  if (typeof record.email !== 'string') return null;
  if (typeof record.plan !== 'string') return null;
  const plan = record.plan as LocalAccountPlan;
  if (!UNLOCK_PLAN_FAMILIES.has(plan) && plan !== 'free') return null;
  return { email: record.email, plan };
}

async function readStatus(): Promise<void> {
  let res: Response;
  try {
    res = await env.fetch(LOCAL_ACCOUNT_ROUTE, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(LOCAL_ACCOUNT_REQUEST_TIMEOUT_MS)
        : undefined,
    });
  } catch {
    return;
  }
  if (!res.ok) return;
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    return;
  }
  const next = parseAccount(parsed);
  if (next === null) {
    if (account !== null) {
      account = null;
      notify();
    }
    return;
  }
  if (account === null || account.email !== next.email || account.plan !== next.plan) {
    account = next;
    notify();
  }
}

/** Re-read the account. Concurrent callers share one request. */
export function refreshLocalAccount(): Promise<void> {
  if (!env.canRun()) return Promise.resolve();
  if (!inflight) {
    inflight = readStatus().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

/** Start the boot read if it has not run. Safe to call repeatedly; never awaited. */
export function startLocalAccountService(): void {
  if (started || !env.canRun()) return;
  started = true;
  void refreshLocalAccount();
}

/** Current signed-in local account, or null. */
export function getLocalAccount(): LocalAccount | null {
  return account;
}

/** Plan family of the signed-in local account, or null for free/signed-out. */
export function getLocalAccountPlanFamily(): LocalAccountPlanFamily | null {
  if (account === null || !UNLOCK_PLAN_FAMILIES.has(account.plan)) return null;
  return account.plan as LocalAccountPlanFamily;
}

/**
 * Whether the local account's plan unlocks premium surfaces. Distinct from
 * `getLocalAccountPlanFamily()` only in intent: this is the boolean the shared
 * access predicate unions in, so a free account (or no account) answers false.
 */
export function isLocalAccountUnlocked(): boolean {
  return getLocalAccountPlanFamily() !== null;
}

/** Fires whenever the account snapshot changes (including clearing to null). */
export function subscribeLocalAccount(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Test seam. Resets module state and swaps the environment. Subscribers stay
 * registered and are told about the reset so their cached view matches.
 */
export function _resetLocalAccountForTests(overrides: Partial<Environment> = {}): void {
  env = { ...defaultEnvironment(), ...overrides, canRun: () => true };
  started = false;
  account = null;
  inflight = null;
  notify();
}
