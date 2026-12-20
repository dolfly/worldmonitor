import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { parse } from 'yaml';

// TO independent verification for DO-683 (SELFHOST_LLM_DAILY_QUOTA) — the
// deployment wiring an operator actually touches. The acceptance criteria
// require the cap to be CONFIGURABLE on a self-host install and the DEFAULT
// behavior to stay unchanged, so the variable must reach the container with
// no pinned default anywhere in the chain, and must be documented where an
// operator looks (compose comments, .env.example, SELF_HOSTING.md). The unit
// suites prove the runtime semantics; these tests pin the wiring so a future
// edit cannot silently drop one surface or ship a pinned default that
// overrides the built-in 50/day anonymous floor and 5000/day key ceiling.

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

describe('SELFHOST_LLM_DAILY_QUOTA deployment wiring (DO-683)', () => {
  it('docker-compose passes the variable to the app container with an empty default', async () => {
    const compose = await read('docker-compose.yml');
    const parsed = parse(compose) as ComposeConfig;
    const value = parsed.services?.worldmonitor?.environment?.SELFHOST_LLM_DAILY_QUOTA;
    assert.equal(
      value,
      '${SELFHOST_LLM_DAILY_QUOTA:-}',
      'worldmonitor must receive SELFHOST_LLM_DAILY_QUOTA through its environment mapping with no pinned default',
    );
  });

  it('no compose expansion pins a concrete default that would override the built-in caps', async () => {
    const compose = await read('docker-compose.yml');
    const expansions = compose.match(/\$\{SELFHOST_LLM_DAILY_QUOTA[^}\r\n]*\}/g) ?? [];
    assert.ok(expansions.length > 0, 'docker-compose.yml must reference SELFHOST_LLM_DAILY_QUOTA');
    for (const expansion of expansions) {
      assert.equal(
        expansion,
        '${SELFHOST_LLM_DAILY_QUOTA:-}',
        `expansion ${expansion} must stay an empty default; a value like :-50 or :-5000 would change behavior for every install that never set the variable`,
      );
    }
  });

  it('.env.example documents the variable with an empty value', async () => {
    const envExample = await read('.env.example');
    const line = envExample
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('SELFHOST_LLM_DAILY_QUOTA'));
    assert.equal(
      line,
      'SELFHOST_LLM_DAILY_QUOTA=',
      '.env.example must ship SELFHOST_LLM_DAILY_QUOTA with an empty value (built-in defaults preserved)',
    );
  });

  it('SELF_HOSTING.md documents the variable in the operator configuration table', async () => {
    const doc = await read('SELF_HOSTING.md');
    assert.match(
      doc,
      /`SELFHOST_LLM_DAILY_QUOTA`/,
      'SELF_HOSTING.md must document SELFHOST_LLM_DAILY_QUOTA',
    );
    // The documented semantics: unset keeps the built-in defaults, 0 denies.
    assert.match(doc, /50\/day\/IP/, 'doc must state the built-in anonymous default');
    assert.match(doc, /5000\/day\/key/, 'doc must state the built-in operator-key default');
    assert.match(doc, /`0` denies/, 'doc must state that 0 denies all direct-LLM calls');
  });

  it('every direct-LLM enforcement surface resolves the shared self-host cap', async () => {
    // AC "整站生效": the gateway (anonymous per-IP + operator per-key), the
    // premium resolver behind chat-analyst, and the widget-agent proxy must
    // all read the same configured value, or one counter would be enforced
    // against different caps per surface.
    for (const surface of [
      'server/gateway.ts',
      'server/_shared/premium-check.ts',
      'api/widget-agent.ts',
    ]) {
      const source = await read(surface);
      assert.match(
        source,
        /resolveSelfHostDirectLlmDailyLimit\(\) \?\?/,
        `${surface} must resolve the configured self-host cap with a built-in fallback`,
      );
    }
  });
});
