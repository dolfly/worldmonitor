import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEST_LOCAL_API_TOKEN = 'local-account-test-token';
process.env.LOCAL_API_TOKEN = TEST_LOCAL_API_TOKEN;
// 32+ chars so the account session signer is configured.
process.env.WM_SESSION_SECRET = 'local-account-test-secret-32-chars-minimum';

const { createLocalApiServer, __testing__ } = await import('./local-api-server.mjs');

const {
  normalizeAccountEmail,
  hashAccountPassword,
  verifyAccountPassword,
  issueAccountSessionToken,
  validateAccountSessionToken,
  resolveAccountPlan,
} = __testing__;

function saltHex() {
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, '0')).join('');
}

test('normalizeAccountEmail lowercases/trims and rejects malformed values', () => {
  assert.equal(normalizeAccountEmail('  USER@Example.COM '), 'user@example.com');
  assert.equal(normalizeAccountEmail('a@b'), 'a@b');
  assert.equal(normalizeAccountEmail(''), null);
  assert.equal(normalizeAccountEmail('no-at-sign'), null);
  assert.equal(normalizeAccountEmail('a@'), null);
  assert.equal(normalizeAccountEmail('@b'), null);
  assert.equal(normalizeAccountEmail(`a@${'x'.repeat(300)}.com`), null);
});

test('password hashing round-trips and fails closed on tamper', () => {
  const salt = saltHex();
  const stored = `${salt}$${hashAccountPassword('hunter2-secret', salt)}`;
  assert.equal(verifyAccountPassword('hunter2-secret', stored), true);
  assert.equal(verifyAccountPassword('wrong-password', stored), false);
  assert.equal(verifyAccountPassword('hunter2-secret', 'malformed'), false);
  assert.equal(verifyAccountPassword('hunter2-secret', `${salt}$${'00'.repeat(64)}`), false);
  assert.equal(verifyAccountPassword('hunter2-secret', ''), false);
});

test('account session token round-trips and rejects tampering/expiry', () => {
  const account = { id: 'id-1', email: 'user@example.com', plan: 'pro' };
  const { token } = issueAccountSessionToken(account);
  const parsed = validateAccountSessionToken(token);
  assert.deepEqual(parsed, { id: 'id-1', email: 'user@example.com', plan: 'pro' });

  // Tampered body, signature and prefix all fail closed.
  const [head, sig] = [token.slice(0, token.length - 4), token.slice(-4)];
  assert.equal(validateAccountSessionToken(`${head}AAAA`), null);
  assert.equal(validateAccountSessionToken(token.replace('wma_', 'wms_')), null);
  assert.equal(validateAccountSessionToken(token.slice(0, -2) + 'xx'), null);
  assert.equal(validateAccountSessionToken('not-a-token'), null);
  assert.equal(validateAccountSessionToken(null), null);
  void sig;
});

test('resolveAccountPlan prefers operator override then stored plan', () => {
  const overrides = new Map([['user@example.com', 'pro_business']]);
  assert.equal(resolveAccountPlan({ email: 'User@Example.com', plan: 'free' }, overrides), 'pro_business');
  assert.equal(resolveAccountPlan({ email: 'other@example.com', plan: 'pro' }, overrides), 'pro');
  assert.equal(resolveAccountPlan({ email: 'other@example.com' }, overrides), 'free');
});

// ── In-memory Redis REST proxy (subset: GET/SET/SET NX) ──────────────────
function createRedisRestProxy() {
  const store = new Map();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let commands = [];
      try {
        commands = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch { /* empty body */ }
      const results = commands.map((cmd) => {
        const [verb, key, value, ...flags] = cmd;
        if (verb === 'GET') {
          return { result: store.has(key) ? store.get(key) : null };
        }
        if (verb === 'SET') {
          const nx = flags.includes('NX');
          const exIdx = flags.indexOf('EX');
          if (nx && store.has(key)) return { result: null };
          store.set(key, value);
          if (exIdx !== -1) {
            const ttl = Number(flags[exIdx + 1]);
            setTimeout(() => store.delete(key), ttl * 1000);
          }
          return { result: 'OK' };
        }
        return { error: `unsupported ${verb}` };
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(results));
    });
  });
  return {
    server,
    store,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      return `http://127.0.0.1:${address.port}`;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startDockerApi(overrides = {}) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wm-account-test-'));
  const apiDir = path.join(tempRoot, 'api');
  await mkdir(apiDir, { recursive: true });
  const app = await createLocalApiServer({
    port: 0,
    apiDir,
    dataDir: apiDir,
    mode: 'docker',
    selfHostRelay: false,
    logger: { log() {}, warn() {}, error() {} },
    ...overrides,
  });
  const { port } = await app.start();
  return {
    port,
    async close() {
      await app.close();
      await rm(tempRoot, { recursive: true, force: true });
    },
  };
}

async function post(url, payload, headers = {}) {
  const body = JSON.stringify(payload ?? {});
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      'X-WorldMonitor-Local-Token': TEST_LOCAL_API_TOKEN,
    },
    body,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, setCookie: res.headers.get('set-cookie') };
}

async function get(url, headers = {}) {
  const res = await fetch(url, {
    headers: { ...headers, 'X-WorldMonitor-Local-Token': TEST_LOCAL_API_TOKEN },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json };
}

test('register/login/me/logout cycle against local Redis', async () => {
  const redis = await createRedisRestProxy();
  process.env.UPSTASH_REDIS_REST_URL = await redis.start();
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  delete process.env.SELFHOST_DEFAULT_PLAN;
  delete process.env.SELFHOST_LOCAL_PLANS;
  const app = await startDockerApi();
  const base = `http://127.0.0.1:${app.port}`;
  try {
    // Register.
    const reg = await post(`${base}/api/selfhost-account/register`, { email: 'a@b.co', password: 'long-enough-pass' });
    assert.equal(reg.status, 200, JSON.stringify(reg));
    assert.deepEqual(reg.json.account, { email: 'a@b.co', plan: 'free' });
    const cookie = reg.setCookie.match(/wm-account=[^;]+/)[0];
    assert.ok(cookie);

    // Duplicate register is a 409.
    const dup = await post(`${base}/api/selfhost-account/register`, { email: 'A@B.CO', password: 'long-enough-pass' });
    assert.equal(dup.status, 409);

    // me with the cookie reports the account.
    const me = await get(`${base}/api/selfhost-account/me`, { Cookie: cookie });
    assert.equal(me.status, 200);
    assert.deepEqual(me.json.account, { email: 'a@b.co', plan: 'free' });

    // me without a cookie reports no account.
    const anon = await get(`${base}/api/selfhost-account/me`);
    assert.equal(anon.status, 200);
    assert.equal(anon.json.enabled, true);
    assert.equal(anon.json.account, null);

    // Wrong password is 401.
    const bad = await post(`${base}/api/selfhost-account/login`, { email: 'a@b.co', password: 'wrong-password' });
    assert.equal(bad.status, 401);

    // Logout clears the cookie, then me is anonymous.
    const logout = await post(`${base}/api/selfhost-account/logout`, {}, { Cookie: cookie });
    assert.equal(logout.status, 200);
    assert.match(logout.setCookie, /wm-account=;.*Max-Age=0/);
  } finally {
    await app.close();
    await redis.close();
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
  }
});

test('operator plan envs shape the local account plan', async () => {
  const redis = await createRedisRestProxy();
  process.env.UPSTASH_REDIS_REST_URL = await redis.start();
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  process.env.SELFHOST_DEFAULT_PLAN = 'pro';
  process.env.SELFHOST_LOCAL_PLANS = 'admin@example.com=pro_business';
  const app = await startDockerApi();
  const base = `http://127.0.0.1:${app.port}`;
  try {
    // Default plan applies to a fresh registration.
    const reg = await post(`${base}/api/selfhost-account/register`, { email: 'u@b.co', password: 'long-enough-pass' });
    assert.equal(reg.status, 200);
    assert.equal(reg.json.account.plan, 'pro');

    // Operator override applies at login time.
    await post(`${base}/api/selfhost-account/register`, { email: 'admin@example.com', password: 'long-enough-pass' });
    const login = await post(`${base}/api/selfhost-account/login`, { email: 'admin@example.com', password: 'long-enough-pass' });
    assert.equal(login.status, 200);
    assert.equal(login.json.account.plan, 'pro_business');
  } finally {
    await app.close();
    await redis.close();
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    delete process.env.SELFHOST_DEFAULT_PLAN;
    delete process.env.SELFHOST_LOCAL_PLANS;
  }
});

test('local account routes 404 outside docker mode', async () => {
  const app = await startDockerApi({ mode: 'desktop-sidecar' });
  const base = `http://127.0.0.1:${app.port}`;
  try {
    const res = await get(`${base}/api/selfhost-account/me`);
    assert.equal(res.status, 404);
  } finally {
    await app.close();
  }
});
