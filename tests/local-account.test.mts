/**
 * Self-host local account service (DO-685 R10).
 *
 * The service reads the sidecar's /api/selfhost-account/me route and exposes
 * the account's local plan for the shared gates. These tests drive it with a
 * scripted fetch so no real network or browser is involved.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  LOCAL_ACCOUNT_ROUTE,
  _resetLocalAccountForTests,
  getLocalAccount,
  getLocalAccountPlanFamily,
  isLocalAccountUnlocked,
  refreshLocalAccount,
  startLocalAccountService,
} from '@/services/local-account';

type Reply = Response | Error | (() => Response | Error | Promise<Response | Error>);

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function accountReply(account: { email: string; plan: string } | null): Response {
  return reply(200, { enabled: true, account });
}

function notFound(): Response {
  return reply(404, { error: 'Not found' });
}

let calls: Array<{ url: string; init: RequestInit | undefined }> = [];
let replies: Reply[] = [];
let unsubscribers: Array<() => void> = [];

function install(): void {
  calls = [];
  replies = [];
  _resetLocalAccountForTests({
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      const next = replies.shift();
      if (next === undefined) throw new Error('unexpected fetch');
      const value = typeof next === 'function' ? await next() : next;
      if (value instanceof Error) throw value;
      return value;
    }) as typeof fetch,
  });
}

beforeEach(() => {
  install();
});

afterEach(() => {
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
});

describe('local-account service', () => {
  it('starts, fetches the route and exposes the account plan', async () => {
    replies.push(accountReply({ email: 'a@b.co', plan: 'pro' }));
    startLocalAccountService();
    await refreshLocalAccount();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, LOCAL_ACCOUNT_ROUTE);
    assert.equal(calls[0].init?.credentials, 'same-origin');
    assert.deepEqual(getLocalAccount(), { email: 'a@b.co', plan: 'pro' });
    assert.equal(getLocalAccountPlanFamily(), 'pro');
    assert.equal(isLocalAccountUnlocked(), true);
  });

  it('treats a free account and a null account as unlocked=false', async () => {
    replies.push(accountReply({ email: 'a@b.co', plan: 'free' }));
    startLocalAccountService();
    await refreshLocalAccount();
    assert.equal(getLocalAccountPlanFamily(), null);
    assert.equal(isLocalAccountUnlocked(), false);
    assert.deepEqual(getLocalAccount(), { email: 'a@b.co', plan: 'free' });

    // A follow-up read reporting no account clears the cached state.
    replies.push(accountReply(null));
    await refreshLocalAccount();
    assert.equal(getLocalAccount(), null);
    assert.equal(isLocalAccountUnlocked(), false);
  });

  it('maps enterprise/pro_business to their family and ignores unknown plans', async () => {
    replies.push(accountReply({ email: 'a@b.co', plan: 'pro_business' }));
    await refreshLocalAccount();
    assert.equal(getLocalAccountPlanFamily(), 'pro_business');

    replies.push(accountReply({ email: 'a@b.co', plan: 'enterprise' }));
    await refreshLocalAccount();
    assert.equal(getLocalAccountPlanFamily(), 'enterprise');

    // An unknown plan is not an unlock and not retained as an account.
    replies.push(accountReply({ email: 'a@b.co', plan: 'bogus' }));
    await refreshLocalAccount();
    assert.equal(getLocalAccount(), null);
    assert.equal(isLocalAccountUnlocked(), false);
  });

  it('stays quiet when the route does not exist (hosted/desktop)', async () => {
    replies.push(notFound());
    startLocalAccountService();
    await refreshLocalAccount();
    assert.equal(getLocalAccount(), null);
    assert.equal(isLocalAccountUnlocked(), false);
  });

  it('does not throw on a transport failure', async () => {
    replies.push(new Error('network down'));
    await refreshLocalAccount();
    assert.equal(getLocalAccount(), null);
  });
});
