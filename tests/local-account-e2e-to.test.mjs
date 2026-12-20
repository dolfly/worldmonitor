/**
 * TO independent end-to-end verification for DO-685 (P2 R10 local account
 * layer). Complements the developer's suite
 * (src-tauri/sidecar/local-account.test.mjs — happy-path cycle, plan envs,
 * desktop 404) by driving the REAL sidecar server (createLocalApiServer,
 * docker mode) over real HTTP against a stateful in-process fake of the
 * Upstash Redis REST /pipeline endpoint, and by attacking the session scheme
 * with self-forged tokens instead of the developer's helpers.
 *
 * Acceptance coverage (issue DO-685):
 *   AC1 "自建可注册/登录，会话本地签发 (WM_SESSION_SECRET)"
 *        → cases 1, 2, 3, 4, 5, 6
 *   AC3 "云端 (hosted) 行为不变"
 *        → case 11 (docker-only routes) + report-level diff inspection
 *          (no api/ additions; wm-account not in CLOUD_SESSION_COOKIES)
 *   AC2 "本地权益生效 (tab/导出/面板随本地 plan)"
 *        → covered at resolver level by tests/do-685-local-account-gates-to.test.mts
 *
 * Cross-check angles the dev suite does not cover:
 *   - Redis row audit (scrypt salt$hash format, no plaintext, normalized email)
 *   - forged/tampered/expired/unknown-plan/trailing-bit-flipped tokens
 *   - cookie attributes (HttpOnly/SameSite/Secure-on-https/Max-Age)
 *   - per-IP rate limit (429 + Retry-After) and input-validation matrix
 *   - Redis failure modes (down / corrupt row / malformed stored hash)
 *   - operator plan override evaluated per-request (no re-login needed)
 *   - logout semantics (stateless token: no server-side revocation)
 *
 * Hermetic: no real network, no real Redis, no cloud calls.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHmac, createHash } from 'node:crypto';

import { createLocalApiServer } from '../src-tauri/sidecar/local-api-server.mjs';

// The sidecar default-denies every route without a per-session local token
// (global auth gate); the docker compose stack sets one at launch.
const TEST_LOCAL_API_TOKEN = 'to-685-local-api-token';
process.env.LOCAL_API_TOKEN = TEST_LOCAL_API_TOKEN;

// ── Stateful fake of the Upstash Redis REST /pipeline endpoint ──────────────

function startFakeRedis() {
  const store = new Map(); // key -> string value
  const commands = [];     // every command array received, in order
  let down = false;        // simulate Redis outage

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (down) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'redis down' }));
        return;
      }
      assert.equal(req.url, '/pipeline', 'sidecar must use the /pipeline endpoint');
      assert.equal(req.headers.authorization, 'Bearer test-redis-token');
      let commands_;
      try {
        commands_ = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        assert.ok(Array.isArray(commands_));
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message ?? err) }));
        return;
      }
      const results = commands_.map((cmd) => {
        commands.push(cmd.map(String));
        const [verb, key, value, ...flags] = cmd.map(String);
        switch (verb.toUpperCase()) {
          case 'GET':
            return { result: store.has(key) ? store.get(key) : null };
          case 'SET': {
            const nx = flags.map((f) => f.toUpperCase()).includes('NX');
            if (nx && store.has(key)) return { result: null };
            store.set(key, value);
            return { result: 'OK' };
          }
          default:
            return { error: `fake redis: unsupported ${verb}` };
        }
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(results));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        store,
        commands,
        setDown(value) { down = value; },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// ── Server boot (docker mode, real HTTP) ────────────────────────────────────

async function startDockerSidecar({ mode = 'docker' } = {}) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wm-to685-'));
  const apiDir = path.join(tempRoot, 'api');
  await mkdir(apiDir, { recursive: true });
  const app = await createLocalApiServer({
    port: 0,
    apiDir,
    dataDir: apiDir,
    mode,
    selfHostRelay: false,
    logger: { log() {}, warn() {}, error() {} },
  });
  const { port } = await app.start();
  return {
    base: `http://127.0.0.1:${port}`,
    async close() {
      await app.close();
      await rm(tempRoot, { recursive: true, force: true });
    },
  };
}

async function api(base, method, route, { body, cookie, ip = '10.0.0.1', headers = {} } = {}) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      'x-real-ip': ip,
      'X-WorldMonitor-Local-Token': TEST_LOCAL_API_TOKEN,
      ...headers,
    },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  let json = null;
  const text = await res.text();
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, setCookie: res.headers.get('set-cookie'), headers: res.headers, text };
}

function cookieValue(setCookie, name) {
  assert.ok(setCookie, 'expected a Set-Cookie header');
  const prefix = `${name}=`;
  const first = setCookie.split(';')[0];
  assert.ok(first.startsWith(prefix), `Set-Cookie must carry ${name}`);
  return decodeURIComponent(first.slice(prefix.length));
}

// ── Self-forged token helpers (TO's own, not the developer's) ───────────────

const SECRET = 'to-685-independent-secret--32+chars!!';

function forgeToken(payload, { secret = SECRET, prefix = 'wma_' } = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${prefix}${body}.${sig}`;
}

/** Flip one of the two unused trailing bits of a base64url signature. */
function trailingBitFlip(sig) {
  const alph = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = sig[sig.length - 1];
  const idx = alph.indexOf(last);
  assert.ok(idx >= 0);
  return `${sig.slice(0, -1)}${alph[idx ^ 1]}`;
}

// ── Shared state ────────────────────────────────────────────────────────────

let redis;
let sidecar;
let savedEnv;

const ENV_KEYS = [
  'WM_SESSION_SECRET',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'SELFHOST_LOCAL_PLANS',
  'SELFHOST_DEFAULT_PLAN',
];

function applyEnv(overrides = {}) {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, {
    WM_SESSION_SECRET: SECRET,
    UPSTASH_REDIS_REST_URL: redis.url,
    UPSTASH_REDIS_REST_TOKEN: 'test-redis-token',
    ...overrides,
  });
}

before(async () => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  redis = await startFakeRedis();
  // UPSTASH_REDIS_REST_URL must be set BEFORE the sidecar boots: in docker mode
  // the SSRF guard trusts exactly the configured Redis origin, registered at
  // app.start() time (per-request env reads only apply to SELFHOST_* / secret).
  applyEnv();
  sidecar = await startDockerSidecar({ mode: 'docker' });
});

after(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await sidecar.close();
  await redis.close();
});

// ── Cases ───────────────────────────────────────────────────────────────────

test('1. register audits the Redis row: scrypt salt$hash, no plaintext, normalized email', async () => {
  applyEnv();
  const res = await api(sidecar.base, 'POST', '/api/selfhost-account/register', {
    body: { email: '  Alice@Example.COM  ', password: 'correct horse battery' },
    ip: '10.1.1.1',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { enabled: true, account: { email: 'alice@example.com', plan: 'free' } });

  // The account must be keyed by sha256 of the normalized email.
  const key = `selfhost-account:email:${createHash('sha256').update('alice@example.com').digest('hex')}`;
  const raw = redis.store.get(key);
  assert.ok(raw, 'account row must exist under the sha256(email) key');
  const row = JSON.parse(raw);
  assert.match(row.id, /^[0-9a-f]{32}$/);
  assert.equal(row.email, 'alice@example.com');
  assert.equal(row.plan, 'free');
  assert.equal(typeof row.createdAt, 'number');
  // scrypt: <32-hex salt>$<128-hex hash>; the plaintext appears nowhere.
  assert.match(row.passwordHash, /^[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.ok(!raw.includes('correct horse'), 'plaintext password must not be stored');

  // Register used SET ... NX exactly once.
  const sets = redis.commands.filter((c) => c[0] === 'SET' && c[1] === key);
  assert.equal(sets.length, 1);
  assert.ok(sets[0].includes('NX'), 'register must use SET NX to avoid clobbering');
});

test('2. email normalization: login with any case; duplicate register is 409', async () => {
  applyEnv();
  const login = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'ALICE@EXAMPLE.COM', password: 'correct horse battery' },
    ip: '10.1.1.2',
  });
  assert.equal(login.status, 200);
  assert.equal(login.json.account.email, 'alice@example.com');

  const dupe = await api(sidecar.base, 'POST', '/api/selfhost-account/register', {
    body: { email: 'alice@example.com', password: 'another password 1' },
    ip: '10.1.1.3',
  });
  assert.equal(dupe.status, 409);
  assert.equal(dupe.json.error, 'account_exists');
});

test('3. wrong password and unknown account share one 401 (no existence leak)', async () => {
  applyEnv();
  const wrong = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'alice@example.com', password: 'wrong password 1' },
    ip: '10.1.1.4',
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.error, 'invalid_credentials');

  const unknown = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'nobody@example.com', password: 'whatever pass 1' },
    ip: '10.1.1.5',
  });
  assert.equal(unknown.status, 401);
  assert.equal(unknown.json.error, 'invalid_credentials');
});

test('4. cookie contract: HttpOnly + SameSite=Lax + 12h Max-Age; Secure only behind https', async () => {
  applyEnv();
  const httpLogin = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'alice@example.com', password: 'correct horse battery' },
    ip: '10.1.1.6',
  });
  assert.equal(httpLogin.status, 200);
  const c = httpLogin.setCookie;
  assert.ok(c.startsWith('wm-account=wma_'), 'account cookie carries the wma_ token');
  assert.match(c, /HttpOnly/i);
  assert.match(c, /SameSite=Lax/i);
  assert.match(c, /Path=\//i);
  assert.match(c, /Max-Age=43200/i, '12h TTL');
  assert.ok(!/Secure/i.test(c), 'plain http must not set Secure');

  const httpsLogin = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'alice@example.com', password: 'correct horse battery' },
    ip: '10.1.1.7',
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.equal(httpsLogin.status, 200);
  assert.match(httpsLogin.setCookie, /; Secure/i, 'https-forwarded requests must set Secure');
});

test('5. /me round-trip with the issued cookie; anonymous gets account:null', async () => {
  applyEnv();
  const login = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'alice@example.com', password: 'correct horse battery' },
    ip: '10.1.1.8',
  });
  const token = cookieValue(login.setCookie, 'wm-account');

  const me = await api(sidecar.base, 'GET', '/api/selfhost-account/me', {
    cookie: `wm-account=${encodeURIComponent(token)}`,
    ip: '10.1.1.8',
  });
  assert.equal(me.status, 200);
  assert.deepEqual(me.json, { enabled: true, account: { email: 'alice@example.com', plan: 'free' } });
  assert.match(me.headers.get('cache-control') || '', /no-store/);

  const anon = await api(sidecar.base, 'GET', '/api/selfhost-account/me', { ip: '10.1.1.9' });
  assert.equal(anon.status, 200);
  assert.deepEqual(anon.json, { enabled: true, account: null });
});

test('6. forged/tampered/expired/unknown-plan tokens all fail closed', async () => {
  applyEnv();
  const login = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'alice@example.com', password: 'correct horse battery' },
    ip: '10.1.1.10',
  });
  const good = cookieValue(login.setCookie, 'wm-account');
  const goodBody = good.slice('wma_'.length).split('.')[0];
  const goodSig = good.slice('wma_'.length).split('.')[1];

  const attempts = {
    'wrong secret': forgeToken(
      { iat: Date.now(), exp: Date.now() + 60_000, n: 'aa', sub: 'x', email: 'alice@example.com', plan: 'enterprise' },
      { secret: 'a-different-secret-that-is-32-chars-long' },
    ),
    'expired (self-signed)': forgeToken(
      { iat: Date.now() - 999_000, exp: Date.now() - 1000, n: 'bb', sub: 'x', email: 'alice@example.com', plan: 'free' },
    ),
    'privilege-escalated plan claim (self-signed)': forgeToken(
      { iat: Date.now(), exp: Date.now() + 60_000, n: 'cc', sub: 'x', email: 'alice@example.com', plan: 'superadmin' },
    ),
    'tampered body': `wma_${goodBody.slice(0, -4)}AAAA.${goodSig}`,
    'trailing-bit-flipped signature': `wma_${goodBody}.${trailingBitFlip(goodSig)}`,
    'anonymous-session prefix': `wms_${goodBody}.${goodSig}`,
    'garbage': 'wma_not-a-token',
  };
  for (const [name, token] of Object.entries(attempts)) {
    const me = await api(sidecar.base, 'GET', '/api/selfhost-account/me', {
      cookie: `wm-account=${encodeURIComponent(token)}`,
      ip: '10.1.1.11',
    });
    assert.equal(me.status, 200, name);
    assert.deepEqual(me.json, { enabled: true, account: null }, `${name} must fail closed`);
  }
});

test('7. operator plan override applies per-request (no re-login); default plan env shapes register', async () => {
  applyEnv({ 'SELFHOST_LOCAL_PLANS': 'alice@example.com=pro_business, garbage, noat=pro' });
  const login = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'alice@example.com', password: 'correct horse battery' },
    ip: '10.1.2.1',
  });
  assert.equal(login.json.account.plan, 'pro_business', 'override wins at login');
  const token = cookieValue(login.setCookie, 'wm-account');

  // The baked token says pro_business; flipping the env changes /me without re-login.
  applyEnv({ 'SELFHOST_LOCAL_PLANS': 'alice@example.com=enterprise' });
  const me = await api(sidecar.base, 'GET', '/api/selfhost-account/me', {
    cookie: `wm-account=${encodeURIComponent(token)}`,
    ip: '10.1.2.1',
  });
  assert.equal(me.json.account.plan, 'enterprise', 'override is evaluated per request');

  // Default plan for NEW registrations comes from SELFHOST_DEFAULT_PLAN.
  applyEnv({ 'SELFHOST_DEFAULT_PLAN': 'pro' });
  const reg = await api(sidecar.base, 'POST', '/api/selfhost-account/register', {
    body: { email: 'bob@example.com', password: 'bob password 123' },
    ip: '10.1.2.2',
  });
  assert.equal(reg.status, 200);
  assert.equal(reg.json.account.plan, 'pro');

  // Unknown default falls back to free; override only accepts unlock plans.
  applyEnv({ 'SELFHOST_DEFAULT_PLAN': 'gold', 'SELFHOST_LOCAL_PLANS': 'carol@example.com=free' });
  const reg2 = await api(sidecar.base, 'POST', '/api/selfhost-account/register', {
    body: { email: 'carol@example.com', password: 'carol password 1' },
    ip: '10.1.2.3',
  });
  assert.equal(reg2.status, 200);
  assert.equal(reg2.json.account.plan, 'free', 'bogus SELFHOST_DEFAULT_PLAN falls back to free');
});

test('8. rate limit: 10 POSTs per minute per client IP, then 429 + Retry-After', async () => {
  applyEnv();
  const ip = '10.1.3.1';
  let last;
  for (let i = 0; i < 10; i += 1) {
    last = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
      body: { email: 'alice@example.com', password: 'wrong password 1' },
      ip,
    });
    assert.notEqual(last.status, 429, `attempt ${i + 1} must not be limited`);
  }
  const limited = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'alice@example.com', password: 'wrong password 1' },
    ip,
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error, 'too_many_requests');
  const retryAfter = Number(limited.headers.get('retry-after'));
  assert.ok(retryAfter >= 1 && retryAfter <= 60, `Retry-After within window, got ${retryAfter}`);

  // A different client IP has its own window.
  const other = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'alice@example.com', password: 'correct horse battery' },
    ip: '10.1.3.2',
  });
  assert.equal(other.status, 200, 'rate limit is per client IP');
});

test('9. input-validation matrix', async () => {
  applyEnv();
  const base = sidecar.base;
  const cases = [
    ['non-JSON content-type', () => api(base, 'POST', '/api/selfhost-account/register', {
      body: '{"email":"d@e.co","password":"12345678"}', headers: { 'content-type': 'text/plain' }, ip: '10.1.4.1',
    }), 415],
    ['oversized password (body trips the 4KB cap first)', () => api(base, 'POST', '/api/selfhost-account/register', {
      body: { email: 'd@e.co', password: `p${'x'.repeat(5000)}` }, ip: '10.1.4.2',
    }), 413],
    ['malformed JSON', () => api(base, 'POST', '/api/selfhost-account/register', {
      body: '{"email":', ip: '10.1.4.3',
    }), 400],
    ['missing @', () => api(base, 'POST', '/api/selfhost-account/register', {
      body: { email: 'not-an-email', password: '12345678' }, ip: '10.1.4.4',
    }), 400],
    ['empty local part', () => api(base, 'POST', '/api/selfhost-account/register', {
      body: { email: '@example.com', password: '12345678' }, ip: '10.1.4.5',
    }), 400],
    ['password 7 chars', () => api(base, 'POST', '/api/selfhost-account/register', {
      body: { email: 'd@e.co', password: '1234567' }, ip: '10.1.4.6',
    }), 400],
    ['password 129 chars', () => api(base, 'POST', '/api/selfhost-account/register', {
      body: { email: 'd@e.co', password: 'x'.repeat(129) }, ip: '10.1.4.7',
    }), 400],
    ['GET on register route', () => api(base, 'GET', '/api/selfhost-account/register', { ip: '10.1.4.8' }), 405],
    ['unknown sub-route', () => api(base, 'GET', '/api/selfhost-account/nope', { ip: '10.1.4.9' }), 405],
  ];
  for (const [name, run, expected] of cases) {
    const res = await run();
    assert.equal(res.status, expected, `${name}: expected ${expected}, got ${res.status} (${res.text.slice(0, 80)})`);
  }

  // A raw >4KB body with a VALID content shape must be 413, proving the byte cap.
  const big = await api(base, 'POST', '/api/selfhost-account/register', {
    body: `{"email":"d@e.co","password":"12345678","pad":"${'x'.repeat(5000)}"}`,
    ip: '10.1.4.10',
  });
  assert.equal(big.status, 413);
});

test('10. Redis failure modes fail safe: 503 on outage/corrupt row; 401 on malformed stored hash', async () => {
  applyEnv();
  redis.setDown(true);
  const regDown = await api(sidecar.base, 'POST', '/api/selfhost-account/register', {
    body: { email: 'down@example.com', password: 'down password 1' },
    ip: '10.1.5.1',
  });
  assert.equal(regDown.status, 503, 'register with Redis down');
  const loginDown = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'alice@example.com', password: 'correct horse battery' },
    ip: '10.1.5.2',
  });
  assert.equal(loginDown.status, 503, 'login with Redis down must not report invalid_credentials');
  redis.setDown(false);

  // Corrupt (unparseable) row -> treated as a service failure, not a bad password.
  const corruptKey = `selfhost-account:email:${createHash('sha256').update('corrupt@example.com').digest('hex')}`;
  redis.store.set(corruptKey, '{not json');
  const loginCorrupt = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'corrupt@example.com', password: 'whatever pass 1' },
    ip: '10.1.5.3',
  });
  assert.equal(loginCorrupt.status, 503);

  // Well-formed row with a malformed passwordHash -> fail-closed 401.
  const badHashKey = `selfhost-account:email:${createHash('sha256').update('badhash@example.com').digest('hex')}`;
  redis.store.set(badHashKey, JSON.stringify({
    id: 'ab'.repeat(16), email: 'badhash@example.com', passwordHash: 'no-separator', plan: 'free', createdAt: 1,
  }));
  const loginBadHash = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'badhash@example.com', password: 'whatever pass 1' },
    ip: '10.1.5.4',
  });
  assert.equal(loginBadHash.status, 401);
});

test('11. logout clears the cookie; the stateless token itself is NOT revoked', async () => {
  applyEnv();
  const login = await api(sidecar.base, 'POST', '/api/selfhost-account/login', {
    body: { email: 'alice@example.com', password: 'correct horse battery' },
    ip: '10.1.6.1',
  });
  const token = cookieValue(login.setCookie, 'wm-account');

  const logout = await api(sidecar.base, 'POST', '/api/selfhost-account/logout', { ip: '10.1.6.1' });
  assert.equal(logout.status, 200);
  assert.deepEqual(logout.json, { enabled: true, account: null });
  assert.match(logout.setCookie, /wm-account=/);
  assert.match(logout.setCookie, /Max-Age=0/, 'logout expires the cookie');

  // Documented actual behavior: HMAC sessions are stateless, so the leaked
  // token keeps validating until its 12h exp. Recorded as a finding (建议级).
  const meAfter = await api(sidecar.base, 'GET', '/api/selfhost-account/me', {
    cookie: `wm-account=${encodeURIComponent(token)}`,
    ip: '10.1.6.1',
  });
  assert.equal(meAfter.status, 200);
  assert.deepEqual(meAfter.json.account, { email: 'alice@example.com', plan: 'free' });
});

test('12. docker-only: desktop-mode sidecar 404s every account route', async () => {
  const desktop = await startDockerSidecar({ mode: 'desktop' });
  try {
    for (const [method, route] of [
      ['POST', '/api/selfhost-account/register'],
      ['POST', '/api/selfhost-account/login'],
      ['POST', '/api/selfhost-account/logout'],
      ['GET', '/api/selfhost-account/me'],
    ]) {
      const res = await api(desktop.base, method, route, {
        body: method === 'POST' ? { email: 'a@b.co', password: '12345678' } : undefined,
        ip: '10.1.7.1',
      });
      assert.equal(res.status, 404, `${method} ${route} must 404 outside docker mode`);
    }
  } finally {
    await desktop.close();
  }
});

test('13. register without Redis configured answers 503, /me still works', async () => {
  // No UPSTASH_* at all: the account store is unavailable but token validation
  // (HMAC-only) must keep working.
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.WM_SESSION_SECRET = SECRET;
  const reg = await api(sidecar.base, 'POST', '/api/selfhost-account/register', {
    body: { email: 'noredisl@example.com', password: 'noredis pass 1' },
    ip: '10.1.8.1',
  });
  assert.equal(reg.status, 503);

  const token = forgeToken({
    iat: Date.now(), exp: Date.now() + 60_000, n: 'dd', sub: 'x', email: 'noredisl@example.com', plan: 'pro',
  });
  const me = await api(sidecar.base, 'GET', '/api/selfhost-account/me', {
    cookie: `wm-account=${encodeURIComponent(token)}`,
    ip: '10.1.8.1',
  });
  assert.equal(me.status, 200);
  assert.deepEqual(me.json.account, { email: 'noredisl@example.com', plan: 'pro' });
});
