import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { parse } from 'yaml';

// TO independent verification for DO-684 (WORLDMONITOR_KEY_QUOTAS) — the
// deployment wiring an operator actually touches. The acceptance criteria
// require per-key rpm/day limits to be CONFIGURABLE on a self-host install
// and the DEFAULT behavior to stay unchanged, so the variable must reach the
// container with no pinned default anywhere in the chain, and must be
// documented where an operator looks (compose comments, .env.example,
// SELF_HOSTING.md). The runtime suites prove the semantics; these tests pin
// the wiring so a future edit cannot silently drop one surface, ship a
// pinned default that overrides the legacy breakers, or let the docs drift
// from the values the code actually uses.

const REPO_ROOT = new URL('..', import.meta.url);

async function read(rel: string): Promise<string> {
  return readFile(new URL(rel, REPO_ROOT), 'utf8');
}

interface ComposeService {
  environment?: Record<string, unknown>;
}

interface ComposeConfig {
  services?: Record<string, ComposeService>;
}

function codeConstant(source: string, name: string): number {
  const match = source.match(new RegExp(`${name}\\s*[:=]\\s*([\\d_]+)`));
  assert.ok(match, `${name} must exist in code`);
  return Number(match![1].replaceAll('_', ''));
}

describe('WORLDMONITOR_KEY_QUOTAS deployment wiring (DO-684)', () => {
  it('docker-compose passes the variable to the app container with an empty default', async () => {
    const compose = await read('docker-compose.yml');
    const parsed = parse(compose) as ComposeConfig;
    const value = parsed.services?.worldmonitor?.environment?.WORLDMONITOR_KEY_QUOTAS;
    assert.equal(
      value,
      '${WORLDMONITOR_KEY_QUOTAS:-}',
      'worldmonitor must receive WORLDMONITOR_KEY_QUOTAS through its environment mapping with no pinned default',
    );
  });

  it('no compose expansion pins a concrete default that would override the legacy breakers', async () => {
    const compose = await read('docker-compose.yml');
    const expansions = compose.match(/\$\{WORLDMONITOR_KEY_QUOTAS[^}\r\n]*\}/g) ?? [];
    assert.ok(expansions.length > 0, 'docker-compose.yml must reference WORLDMONITOR_KEY_QUOTAS');
    for (const expansion of expansions) {
      assert.equal(
        expansion,
        '${WORLDMONITOR_KEY_QUOTAS:-}',
        `expansion ${expansion} must stay an empty default; a pinned JSON default would change behavior for every install that never set the variable`,
      );
    }
  });

  it('.env.example documents the variable with an empty value and the JSON shape', async () => {
    const envExample = await read('.env.example');
    const line = envExample
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('WORLDMONITOR_KEY_QUOTAS'));
    assert.ok(line, '.env.example must list WORLDMONITOR_KEY_QUOTAS');
    assert.equal(
      line,
      'WORLDMONITOR_KEY_QUOTAS=',
      'the documented default must be empty so the legacy 1000 rpm + 100k/day behaviour stays in force',
    );
    const at = envExample.indexOf('WORLDMONITOR_KEY_QUOTAS');
    const block = envExample.slice(Math.max(0, at - 1200), at);
    assert.match(block, /\{"[\w-]+"\s*:\s*\{\s*"rpm"/, 'the docs must show the per-key JSON shape');
    assert.match(block, /"rpm"\s*:/, 'the docs must name the rpm field');
    assert.match(block, /"day"\s*:/, 'the docs must name the day field');
    assert.match(block, /"mcpDay"\s*:/, 'the docs must name the mcpDay field');
  });

  it('SELF_HOSTING.md documents the variable and its unset-fields semantics', async () => {
    const selfhosting = await read('SELF_HOSTING.md');
    assert.ok(selfhosting.includes('WORLDMONITOR_KEY_QUOTAS'), 'SELF_HOSTING.md must document the variable');
    assert.match(selfhosting, /Each field is optional/, 'the docs must say fields may be omitted');
    assert.match(selfhosting, /unconfigured keys keep the legacy behaviour exactly/i, 'the docs must promise AC2 (default behaviour unchanged)');
    assert.match(selfhosting, /rpm`\/\s*`day` configured enforces its REST limits even while `API_RATE_LIMIT_ENFORCE` is off/i, 'the docs must state REST-field-configured keys enforce without the global flag');
    assert.match(selfhosting, /only `mcpDay` changes just the MCP ceiling/i, 'the docs must state mcpDay-only keys do not flip REST enforcement (F1 fix)');
  });

  it('the documented legacy breakers match the values the code enforces', async () => {
    const selfhosting = await read('SELF_HOSTING.md');
    const rateLimitJs = await read('api/_api-key-rate-limit.js');
    const highUsageTs = await read('server/_shared/high-usage-alarm.ts');
    const rpm = codeConstant(rateLimitJs, 'ENTERPRISE_API_RATE_LIMIT');
    const restDay = codeConstant(highUsageTs, 'restRequests');
    const mcpDay = codeConstant(highUsageTs, 'mcpUnits');
    // The doc's prose must not drift from the code's circuit breakers.
    assert.ok(
      selfhosting.includes(`default ${rpm}`),
      `SELF_HOSTING.md must state the legacy ${rpm} rpm breaker`,
    );
    assert.ok(
      selfhosting.includes(`default ${restDay}`),
      `SELF_HOSTING.md must state the legacy ${restDay}/day REST breaker`,
    );
    assert.ok(
      selfhosting.includes(`default ${mcpDay}`),
      `SELF_HOSTING.md must state the legacy ${mcpDay}/day MCP breaker`,
    );
  });

  it('REST and MCP read the quota from ONE shared resolver (no drift between surfaces)', async () => {
    const gateway = await read('server/gateway.ts');
    const mcpDispatch = await read('api/mcp/dispatch.ts');
    for (const [name, source] of [['gateway', gateway], ['mcp dispatch', mcpDispatch]] as const) {
      assert.match(
        source,
        /import\s*\{[^}]*resolveOperatorKeyQuota[^}]*\}\s*from\s*'.*_shared\/operator-key-quota'/,
        `${name} must import resolveOperatorKeyQuota from the shared module`,
      );
    }
  });
});
