/**
 * DO-680 (TO independent verification) — SELFHOST_UNLOCK_ALL runtime probes
 * against a REAL local-api-server (no mocks for the server under test).
 *
 * The developer's sidecar suite covers that `unlockAll` rides on every
 * /api/selfhost-key answer. What it does not pin down is the acceptance
 * criterion "API-only 面仍不开放": the operator switch must change ONLY the
 * frontend gating answer channel and nothing else:
 *
 *   - it never whitelists a bad desktop key (POST of an invalid key still
 *     comes back `invalid`, no cookie),
 *   - it never relays a keyless premium request to the cloud (the request
 *     still lands on the local handler),
 *   - only the literal '1' enables it ('yes' / 'true' stay closed, so an
 *     operator cannot open the install by accident).
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.LOCAL_API_TOKEN = 'do680-sidecar-test-token';
const { createLocalApiServer, __testing__ } = await import('./local-api-server.mjs');

const ACTIVE_KEY = `wm_${'a'.repeat(40)}`;
const INVALID_KEY = `wm_${'c'.repeat(40)}`;
const PREMIUM_PATH = '/api/market/v1/analyze-stock';
const ENV_KEYS = [
  'WORLDMONITOR_SELFHOST_RELAY',
  'SELFHOST_UNLOCK_ALL',
  'WORLDMONITOR_PUBLIC_HTTPS',
  'WORLDMONITOR_API_KEY',
  'WORLDMONITOR_VALID_KEYS',
  'LOCAL_API_APP_VERSION',
  'CONVEX_URL',
];

const LOCAL_ECHO_HANDLER = `export default (req) => Response.json({
  source: 'local',
  cookie: req.headers.get('cookie'),
  key: req.headers.get('x-worldmonitor-key'),
});`;

async function listen(server, host = '127.0.0.1', port = 0) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  return server.address().port;
}

async function readStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function answerSessionMint(req, res) {
  if (!new URL(req.url || '/', 'http://127.0.0.1').pathname.endsWith('/api/wm-session')) return false;
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, exp: Date.now() + 60 * 60 * 1000, token: 'wms_test' }));
  return true;
}

/** Fake cloud: answers /api/desktop-key/status, records anything relayed. */
async function setupCloud() {
  const statusCalls = [];
  const relayed = [];
  const verdicts = new Map([[ACTIVE_KEY, 'active'], [INVALID_KEY, 'invalid']]);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (answerSessionMint(req, res)) return;
    if (url.pathname === '/api/desktop-key/status') {
      statusCalls.push(req.headers['x-worldmonitor-key']);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ verdict: verdicts.get(req.headers['x-worldmonitor-key']) ?? 'invalid', planFamily: 'pro' }));
      return;
    }
    relayed.push(url.pathname);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ source: 'cloud' }));
  });
  const port = await listen(server);
  return {
    statusCalls,
    relayed,
    remoteBase: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function setupApiDir(files) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wm-do680-sidecar-'));
  const apiDir = path.join(tempRoot, 'api');
  await mkdir(apiDir, { recursive: true });
  await Promise.all(Object.entries(files).map(async ([rel, source]) => {
    const abs = path.join(apiDir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, source, 'utf8');
  }));
  return { apiDir, cleanup: () => rm(tempRoot, { recursive: true, force: true }) };
}

function apiRequest(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers: {
        'X-WorldMonitor-Local-Token': process.env.LOCAL_API_TOKEN,
        ...(payload !== undefined ? { 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode || 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function withSidecar(run, { env = {} } = {}) {
  const cloud = await setupCloud();
  const localApi = await setupApiDir({ 'market/v1/analyze-stock.js': LOCAL_ECHO_HANDLER });
  const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.LOCAL_API_APP_VERSION = '9.8.7';
  Object.assign(process.env, env);
  const app = await createLocalApiServer({
    port: 0,
    apiDir: localApi.apiDir,
    remoteBase: cloud.remoteBase,
    allowPrivateRemoteBase: true,
    mode: 'docker',
    logger: { log() {}, warn() {}, error() {} },
  });
  const { port } = await app.start();
  try {
    await run({ cloud, port });
  } finally {
    await app.close();
    await localApi.cleanup();
    await cloud.close();
    __testing__.resetSelfHostTimings();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('DO-680 R4: SELFHOST_UNLOCK_ALL=1 does NOT whitelist an invalid desktop key', async () => {
  await withSidecar(async ({ port }) => {
    const response = await apiRequest(port, '/api/selfhost-key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: { key: INVALID_KEY },
    });
    assert.equal(response.json.status, 'invalid');
    assert.equal(response.json.unlockAll, true, 'the answer still reports the switch');
    const cookie = String(response.headers['set-cookie'] ?? '');
    assert.ok(cookie.includes('Max-Age=0'), 'an invalid key CLEARS the cookie, never stores it');
    assert.ok(!cookie.includes('wm_'), 'the rejected key value is not persisted');
  }, { env: { SELFHOST_UNLOCK_ALL: '1' } });
});

test('DO-680 R4: SELFHOST_UNLOCK_ALL=1 does NOT relay a keyless premium request to the cloud', async () => {
  await withSidecar(async ({ cloud, port }) => {
    const response = await apiRequest(port, PREMIUM_PATH, {
      headers: { 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.source, 'local', 'served by the local handler, not the cloud');
    assert.deepEqual(cloud.relayed, [], 'nothing reached the cloud');
    assert.deepEqual(cloud.statusCalls, [], 'no key verdict was asked for');
  }, { env: { SELFHOST_UNLOCK_ALL: '1' } });
});

test('DO-680 R4: only the literal 1 enables the switch', async () => {
  for (const value of ['yes', 'true', '0']) {
    await withSidecar(async ({ port }) => {
      const response = await apiRequest(port, '/api/selfhost-key');
      assert.equal(response.json.unlockAll, false, `SELFHOST_UNLOCK_ALL=${value} stays closed`);
    }, { env: { SELFHOST_UNLOCK_ALL: value } });
  }
  await withSidecar(async ({ port }) => {
    const response = await apiRequest(port, '/api/selfhost-key');
    assert.equal(response.json.unlockAll, true);
  }, { env: { SELFHOST_UNLOCK_ALL: '1' } });
});
