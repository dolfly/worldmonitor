import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// TO independent verification for DO-684 (WORLDMONITOR_KEY_QUOTAS) — MCP side.
//
// The developer suite (mcp-operator-key-daily-ceiling.test.mjs) uses
// tests/helpers/mcp-pro-deps.mjs, whose pipeline mock keeps ONE shared counter
// for every 2-key EVAL — faithful to the script but unable to distinguish
// Redis keys, so "key-a's exhaustion does not drain key-b" could never be
// observed with it. This suite swaps in a per-key emulator of the same
// RESERVE_QUOTA_SCRIPT semantics (counter + floor-marker maps keyed by the
// actual Redis key arguments) and drives the REAL dispatchToolsCall + REAL
// operator-key-quota resolver to prove:
//
//   AC1 - per-key isolation: key-a at its mcpDay cap does not affect key-b
//       - a configured mcpDay is what the EVAL receives as its limit
//   AC2 - rpm/day-only, malformed or other-key-only config leaves the MCP
//         ceiling at the legacy 10000 units/day
//       - a stringly-typed mcpDay ("2") is honoured, per the documented
//         compose leniency
//
// Bearer resolution is stubbed: WORLDMONITOR_VALID_KEYS bypasses it, so it is
// not part of this acceptance slice.

import { OPERATOR_KEY_DAILY_CEILINGS } from '../server/_shared/high-usage-alarm.ts';
import { hashKeySync } from '../server/_shared/usage-identity.ts';
import { dispatchToolsCall } from '../api/mcp/dispatch.ts';

const MCP_DEFAULT = OPERATOR_KEY_DAILY_CEILINGS.mcpUnits; // 10_000

/**
 * Per-key in-memory pipeline with the same semantics as
 * tests/helpers/mcp-pro-deps.mjs's 2-key EVAL branch, except counters and
 * floor markers live in Maps keyed by the command's Redis key arguments, so
 * two operator keys meter independently like real Redis.
 */
function makePerKeyPipeline() {
  const counters = new Map(); // counter key -> number
  const floors = new Map(); // floor key -> number | -1 (unlimited seen)
  const evalArgs = [];
  const pipeline = async (commands) => {
    const out = [];
    for (const cmd of commands) {
      if (cmd[0] === 'EVAL' && Number(cmd[2]) === 2) {
        const counterKey = cmd[3];
        const floorKey = cmd[4];
        const limitRaw = cmd[5];
        const weightRaw = Number(cmd[7]);
        const weight = Number.isFinite(weightRaw) && weightRaw >= 1 ? weightRaw : 1;
        evalArgs.push({ counterKey, floorKey, limit: limitRaw, weight });
        const unlimited = limitRaw === '' || limitRaw === undefined || limitRaw === null;
        const limit = unlimited ? null : Number(limitRaw);
        const counter = (counters.get(counterKey) ?? 0) + weight;
        counters.set(counterKey, counter);
        let limitFloor = floors.get(floorKey) ?? null;
        if (unlimited) {
          floors.set(floorKey, -1);
          out.push({ result: [1, counter] });
        } else if (!Number.isFinite(limit) || limit < 0) {
          counters.set(counterKey, Math.max(0, counter - weight));
          out.push({ result: [-1, 0] });
        } else if (counter <= limit) {
          if (limitFloor !== -1 && (limitFloor === null || limit > limitFloor)) {
            floors.set(floorKey, limit);
          }
          out.push({ result: [1, counter] });
        } else {
          let next = Math.max(0, counter - weight);
          if (limitFloor !== -1) {
            const clampTo = limitFloor !== null && limitFloor > limit ? limitFloor : limit;
            if (next > clampTo) next = clampTo;
          }
          counters.set(counterKey, next);
          out.push({ result: [0, next] });
        }
      } else if (cmd[0] === 'INCR') {
        const next = (counters.get(cmd[1]) ?? 0) + 1;
        counters.set(cmd[1], next);
        out.push({ result: next });
      } else if (cmd[0] === 'DECR' || cmd[0] === 'DECRBY') {
        const by = cmd[0] === 'DECRBY' ? Number(cmd[2] ?? 1) : 1;
        const next = Math.max(0, (counters.get(cmd[1]) ?? 0) - by);
        counters.set(cmd[1], next);
        out.push({ result: next });
      } else if (cmd[0] === 'GET') {
        out.push({ result: null });
      } else if (cmd[0] === 'EXPIRE' || cmd[0] === 'EXPIREAT' || cmd[0] === 'SET') {
        out.push({ result: cmd[0] === 'SET' ? 'OK' : 1 });
      } else {
        out.push({ result: null });
      }
    }
    return out;
  };
  return { pipeline, counters, evalArgs };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// get_feed_digest is a free-tier tool and skips the quota branch; a paid
// non-free tool is what an operator key is metered on. Its downstream fetch
// is stubbed (same approach as the developer suite) so no network happens.
const TOOL = 'get_food_stocks';
const originalFetch = globalThis.fetch;
globalThis.fetch = async () =>
  jsonResponse({ records: [{ countryCode: 'EG' }], unavailable: false });

function setQuotas(raw) {
  if (raw === undefined) delete process.env.WORLDMONITOR_KEY_QUOTAS;
  else process.env.WORLDMONITOR_KEY_QUOTAS = raw;
}

const ORIGINAL_QUOTAS = process.env.WORLDMONITOR_KEY_QUOTAS;

async function callWithKey(pipeline, apiKey) {
  return dispatchToolsCall(
    new Request('https://worldmonitor.app/mcp'),
    { kind: 'env_key', apiKey },
    { requestId: `req-${apiKey}`, redisPipeline: pipeline },
    { id: 7, params: { name: TOOL, arguments: { country_code: 'EG' } } },
    {},
  );
}

describe('MCP operator-key quota isolation (DO-684 TO)', { after() { setQuotas(ORIGINAL_QUOTAS); globalThis.fetch = originalFetch; } }, () => {
  it('per-key isolation: exhausting key-a mcpDay does not drain key-b, and each EVAL targets its own identity', async () => {
    setQuotas(JSON.stringify({ 'key-a': { mcpDay: 1 }, 'key-b': { mcpDay: 3 } }));
    const mock = makePerKeyPipeline();

    assert.equal((await callWithKey(mock.pipeline, 'key-a')).status, 200);
    const denied = await callWithKey(mock.pipeline, 'key-a');
    assert.equal(denied.status, 429);
    const deniedBody = await denied.json();
    assert.equal(deniedBody.jsonrpc, '2.0');
    assert.equal(deniedBody.id, 7);
    assert.equal(deniedBody.error.code, -32029);
    assert.equal(deniedBody.error.message, 'Daily MCP quota exceeded (1/day). Resets at next UTC midnight.');
    assert.equal(deniedBody.error.data.reason, 'quota-exceeded');
    assert.equal(deniedBody.error.data.limit, 1);
    assert.equal(deniedBody.error.data.sharedWithRestApi, false);
    // NOTE: the denial also carries an upgradeUrl/nextStep aimed at SaaS
    // customers, which is noise for a self-host operator key (finding F2).

    // key-b has its own counter AND its own ceiling: three calls fit, the
    // fourth would not — independent of what key-a spent.
    assert.equal((await callWithKey(mock.pipeline, 'key-b')).status, 200);
    assert.equal((await callWithKey(mock.pipeline, 'key-b')).status, 200);
    assert.equal((await callWithKey(mock.pipeline, 'key-b')).status, 200);
    assert.equal((await callWithKey(mock.pipeline, 'key-b')).status, 429);

    const keysA = mock.evalArgs.filter((a) => a.counterKey.includes(hashKeySync('key-a')));
    const keysB = mock.evalArgs.filter((a) => a.counterKey.includes(hashKeySync('key-b')));
    assert.ok(keysA.length >= 2 && keysB.length >= 4, 'each key must meter on its own Redis key');
    assert.ok(keysA.every((a) => a.limit === 1), 'key-a EVAL limit is its configured mcpDay');
    assert.ok(keysB.every((a) => a.limit === 3), 'key-b EVAL limit is its configured mcpDay');
  });

  it('a key configured with ONLY rpm/day keeps the legacy MCP ceiling', async () => {
    setQuotas(JSON.stringify({ 'key-a': { rpm: 60, day: 100 } }));
    const mock = makePerKeyPipeline();
    assert.equal((await callWithKey(mock.pipeline, 'key-a')).status, 200);
    const quotaEval = mock.evalArgs.find((a) => a.counterKey.includes(hashKeySync('key-a')));
    assert.equal(quotaEval.limit, MCP_DEFAULT);
  });

  it('malformed config leaves the key on the legacy MCP ceiling', async () => {
    setQuotas('not-json');
    const mock = makePerKeyPipeline();
    assert.equal((await callWithKey(mock.pipeline, 'key-a')).status, 200);
    const quotaEval = mock.evalArgs.find((a) => a.counterKey.includes(hashKeySync('key-a')));
    assert.equal(quotaEval.limit, MCP_DEFAULT);
  });

  it('a quota for a DIFFERENT key leaves this key on the legacy MCP ceiling', async () => {
    setQuotas(JSON.stringify({ 'some-other-key': { mcpDay: 1 } }));
    const mock = makePerKeyPipeline();
    assert.equal((await callWithKey(mock.pipeline, 'key-a')).status, 200);
    const quotaEval = mock.evalArgs.find((a) => a.counterKey.includes(hashKeySync('key-a')));
    assert.equal(quotaEval.limit, MCP_DEFAULT);
  });

  it('a stringly-typed mcpDay ("2") is honoured end to end', async () => {
    setQuotas('{"key-a":{"mcpDay":"2"}}');
    const mock = makePerKeyPipeline();
    assert.equal((await callWithKey(mock.pipeline, 'key-a')).status, 200);
    assert.equal((await callWithKey(mock.pipeline, 'key-a')).status, 200);
    assert.equal((await callWithKey(mock.pipeline, 'key-a')).status, 429);
  });
});
