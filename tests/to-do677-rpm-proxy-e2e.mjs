// TO independent E2E for DO-677 P0-1: per-key rpm quota behind the self-host
// redis-rest proxy (EVAL blocked) must be enforced, not fail open.
//
// Runs the REAL `checkBurst` from api/_api-key-rate-limit.js against a REAL
// docker/redis-rest-proxy.mjs backed by a REAL Redis 7 — no mocked fetch.
//
// Usage:
//   PROXY_URL=http://127.0.0.1:18079 PROXY_TOKEN=... node tests/to-do677-rpm-proxy-e2e.mjs [moduleDir]
//
// `moduleDir` defaults to the repo root (tests the PR code). Point it at a
// worktree of the pre-fix base (eb4401f10) for the fail-open control.

import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PROXY_URL = process.env.PROXY_URL;
const PROXY_TOKEN = process.env.PROXY_TOKEN;
if (!PROXY_URL || !PROXY_TOKEN) {
  console.error('PROXY_URL and PROXY_TOKEN are required');
  process.exit(2);
}

const moduleDir = path.resolve(process.argv[2] ?? new URL('..', import.meta.url).pathname);
const RUN = `toe2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

process.env.UPSTASH_REDIS_REST_URL = PROXY_URL;
process.env.UPSTASH_REDIS_REST_TOKEN = PROXY_TOKEN;
delete process.env.VERCEL_ENV; // production prefix ''

async function pipeline(commands) {
  const res = await fetch(`${PROXY_URL}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${PROXY_TOKEN}` },
    body: JSON.stringify(commands),
  });
  return res.json();
}

const results = { pass: 0, fail: 0 };
function check(name, fn) {
  try {
    fn();
    results.pass++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    results.fail++;
    console.log(`FAIL  ${name}: ${err.message}`);
  }
}

const mod = await import(pathToFileURL(path.join(moduleDir, 'api/_api-key-rate-limit.js')).href
  + `?run=${RUN}`);

const keyA = `${RUN}-key-a`;
const keyB = `${RUN}-key-b`;
const fwKeyA = `rl:apikey:min:fw:${keyA}`;
const RPM = 3;

console.log(`module: ${moduleDir}`);
console.log(`run id: ${RUN}`);

// 1. rpm=3: first 3 admitted, 4th and 5th rejected with limit/reset.
const seen = [];
for (let i = 1; i <= 5; i++) seen.push(await mod.checkBurst(RPM, keyA));
check('requests 1-3 admitted (ok:true)', () => {
  assert.deepEqual(seen.slice(0, 3), [{ ok: true }, { ok: true }, { ok: true }]);
});
check('request 4 rejected (ok:false, limit=3, reset epoch-ms)', () => {
  assert.equal(seen[3].ok, false);
  assert.equal(seen[3].limit, RPM);
  assert.equal(typeof seen[3].reset, 'number');
  assert.ok(seen[3].reset > Date.now() - 1000, 'reset is a near-future epoch ms');
});
check('request 5 still rejected (not fail-open)', () => {
  assert.equal(seen[4].ok, false);
});
check('no request returned ok:null (fail-open marker)', () => {
  assert.ok(seen.every((r) => r.ok !== null));
});

// 2. Different key has an independent bucket.
check('different key admitted independently', async () => {});
const other = await mod.checkBurst(RPM, keyB);
check('different key admitted independently', () => assert.deepEqual(other, { ok: true }));

// 3. Backend evidence: the non-Lua fixed-window counter exists with TTL,
//    and no Lua sliding-window sorted-set leaked through.
const [fwTtl, luaKeys] = await pipeline([
  ['TTL', fwKeyA],
  ['KEYS', `rl:apikey:min:${keyA}*`],
]);
check(`fallback counter ${fwKeyA} exists with 0<TTL<=60`, () => {
  const ttl = Number(fwTtl.result);
  assert.ok(ttl > 0 && ttl <= 60, `ttl=${ttl}`);
});
check('no Lua sliding-window keys created (proxy really blocked EVAL)', () => {
  assert.equal((luaKeys.result ?? []).length, 0);
});
const [fwVal] = await pipeline([['GET', fwKeyA]]);
check('fixed-window counter counted 5 hits', () => assert.equal(Number(fwVal.result), 5));

// 4. Window rollover: after TTL expiry the key is admitted again.
console.log('  ..  waiting up to 65s for the 60s window to roll over');
let rolled = null;
for (let waited = 0; waited <= 65; waited += 5) {
  if (waited > 0) await new Promise((r) => setTimeout(r, 5000));
  const [ttl] = await pipeline([['TTL', fwKeyA]]);
  if (Number(ttl.result) < 0) { rolled = await mod.checkBurst(RPM, keyA); break; }
}
check('after window expiry the key is admitted again', () => {
  assert.ok(rolled, 'window never expired within 65s');
  assert.deepEqual(rolled, { ok: true });
});

// cleanup
await pipeline([['DEL', fwKeyA, `rl:apikey:min:fw:${keyB}`]]);

console.log(`\n${results.pass} passed, ${results.fail} failed`);
process.exit(results.fail === 0 ? 0 : 1);
