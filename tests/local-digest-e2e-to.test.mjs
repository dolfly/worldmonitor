/**
 * TO independent end-to-end verification for DO-682 (P1 R5 local alert rules
 * + AI digest). Complements the developer's unit suite
 * (tests/local-digest-{config,delivery,story}.test.mjs) by driving the real
 * service entrypoint (scripts/seed-alert-digest-local.mjs) as a subprocess
 * against in-process fakes:
 *
 *   - a stateful mock of the Upstash Redis REST proxy (the compose
 *     `redis-rest` leg), recording every command for assertions;
 *   - a webhook receiver capturing raw bodies + headers (HMAC verified);
 *   - a mock Ollama OpenAI-compatible endpoint (operator-key LLM path).
 *
 * Acceptance coverage:
 *   AC1 "自建可配置告警规则并送达 (webhook / 邮件)" → cases 1, 4, 5, 6, 9, 10
 *   AC2 "AI digest 本地生成可用 (LLM 花费由 operator key 承担)" → cases 2, 3
 *
 * No real network, no real Redis, no real LLM spend: every case is hermetic.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'seed-alert-digest-local.mjs');

// ── Mock Upstash Redis REST ───────────────────────────────────────────────────

function startMockRedis() {
  const strings = new Map();   // key -> value
  const zsets = new Map();     // key -> [{ member, score }]
  const hashes = new Map();    // key -> Map(field -> value)
  const sets = new Map();      // key -> [member]
  const commands = [];         // every command array received, in order

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let reply;
      try {
        const cmd = JSON.parse(raw);
        assert.ok(Array.isArray(cmd), 'command body must be a JSON array');
        commands.push(cmd);
        reply = { result: runCommand(cmd) };
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message ?? err) }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });

  function runCommand(cmd) {
    const [op, ...args] = cmd.map(String);
    switch (op.toUpperCase()) {
      case 'GET':
        return strings.has(args[0]) ? strings.get(args[0]) : null;
      case 'SET':
        strings.set(args[0], args[1]);
        return 'OK';
      case 'ZRANGEBYSCORE': {
        const [key, minRaw, maxRaw, ...rest] = args;
        const min = Number(minRaw);
        const max = maxRaw === '+inf' ? Infinity : Number(maxRaw);
        const withScores = rest.some((r) => r.toUpperCase() === 'WITHSCORES');
        let offset = 0;
        let count = Infinity;
        const limitAt = rest.findIndex((r) => r.toUpperCase() === 'LIMIT');
        if (limitAt >= 0) {
          offset = Number(rest[limitAt + 1]);
          count = Number(rest[limitAt + 2]);
        }
        const members = (zsets.get(key) ?? [])
          .filter((e) => e.score >= min && e.score <= max)
          .sort((a, b) => a.score - b.score)
          .slice(offset, offset + count);
        if (!withScores) return members.map((e) => e.member);
        const flat = [];
        for (const e of members) flat.push(e.member, String(e.score));
        return flat;
      }
      case 'HMGET': {
        const [key, ...fields] = args;
        const h = hashes.get(key);
        return fields.map((f) => (h?.has(f) ? h.get(f) : null));
      }
      case 'SMEMBERS':
        return [...(sets.get(args[0]) ?? [])];
      default:
        throw new Error(`mock redis: unsupported command ${op}`);
    }
  }

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        server,
        strings,
        commands,
        seedStory({ hash, scoreMs, fields, sources }) {
          const key = `digest:accumulator:v1:${fields.__variant ?? 'full'}:${fields.__lang ?? 'en'}`;
          if (!zsets.has(key)) zsets.set(key, []);
          zsets.get(key).push({ member: hash, score: scoreMs });
          const h = new Map();
          for (const [k, v] of Object.entries(fields)) {
            if (!k.startsWith('__')) h.set(k, String(v));
          }
          hashes.set(`story:track:v1:${hash}`, h);
          if (sources) sets.set(`story:sources:v1:${hash}`, sources);
        },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// ── Mock webhook receiver ─────────────────────────────────────────────────────

function startWebhookReceiver({ status = 200 } = {}) {
  const hits = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/hook`,
        hits,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// ── Mock Ollama (OpenAI-compatible chat completions) ─────────────────────────

function startMockOllama({ fail = false } = {}) {
  const hits = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      hits.push({ url: req.url, body: raw });
      if (fail) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'ollama down' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Operator-LLM summary: critical event led the day.' } }],
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        hits,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// ── Service runner ────────────────────────────────────────────────────────────

function runService(env, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        // Isolate from any developer-machine leftovers.
        DIGEST_LOCAL_CONFIG: '',
        DIGEST_LOCAL_CONFIG_JSON: '',
        RESEND_API_KEY: '',
        OPENROUTER_API_KEY: '',
        OLLAMA_API_URL: '',
        AI_DIGEST_ENABLED: '1',
        DIGEST_LOCAL_ALLOW_PRIVATE_WEBHOOKS: '0',
        DIGEST_RUN_ONCE: '1',
        UPSTASH_REDIS_REST_TOKEN: 'to-test-token',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const killer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`service did not exit within ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(killer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr });
    });
  });
}

function currentUtcHour() {
  return new Date().getUTCHours();
}

function dueRule(overrides = {}) {
  return {
    id: 'to-rule',
    digestMode: 'daily',
    digestHour: currentUtcHour(),
    digestTimezone: 'UTC',
    sensitivity: 'high',
    aiDigestEnabled: true,
    ...overrides,
  };
}

function configOf(...rules) {
  return JSON.stringify({ rules });
}

function seedWindowStories(redis, nowMs, { variant = 'full', lang = 'en' } = {}) {
  // In-window stories: critical + high + medium, score-ranked; plus a stale
  // story (freshness floor) and a severity-less one (shape floor).
  redis.seedStory({
    hash: 'h-crit', scoreMs: nowMs - 3600e3,
    fields: {
      __variant: variant, __lang: lang,
      title: 'Critical event', severity: 'critical', publishedAt: String(nowMs - 7200e3),
      link: 'https://example.com/crit', currentScore: '90', description: 'd', category: 'c',
    },
    sources: ['Reuters', 'AP'],
  });
  redis.seedStory({
    hash: 'h-high', scoreMs: nowMs - 3600e3,
    fields: {
      __variant: variant, __lang: lang,
      title: 'High event', severity: 'high', publishedAt: String(nowMs - 7200e3),
      link: 'https://example.com/high', currentScore: '80',
    },
  });
  redis.seedStory({
    hash: 'h-med', scoreMs: nowMs - 3600e3,
    fields: {
      __variant: variant, __lang: lang,
      title: 'Medium event', severity: 'medium', publishedAt: String(nowMs - 7200e3),
      currentScore: '70',
    },
  });
  redis.seedStory({
    hash: 'h-stale', scoreMs: nowMs - 3600e3,
    fields: {
      __variant: variant, __lang: lang,
      title: 'Stale critical event', severity: 'critical', publishedAt: String(nowMs - 72 * 3600e3),
      currentScore: '99',
    },
  });
  redis.seedStory({
    hash: 'h-nosev', scoreMs: nowMs - 3600e3,
    fields: {
      __variant: variant, __lang: lang,
      title: 'No severity story', publishedAt: String(nowMs - 7200e3), currentScore: '60',
    },
  });
}

const SECRET = 'to-signing-secret';

// ── Cases ─────────────────────────────────────────────────────────────────────

test('1. due rule: signed webhook delivery, sensitivity filter, score order, last-sent written', async () => {
  const redis = await startMockRedis();
  const hook = await startWebhookReceiver();
  try {
    const nowMs = Date.now();
    seedWindowStories(redis, nowMs);
    const rule = dueRule({ channels: [{ type: 'webhook', url: hook.url, signingSecret: SECRET }] });
    const run = await runService({
      DIGEST_LOCAL_CONFIG_JSON: configOf(rule),
      UPSTASH_REDIS_REST_URL: redis.url,
      AI_DIGEST_ENABLED: '0',
      DIGEST_LOCAL_ALLOW_PRIVATE_WEBHOOKS: '1',
    });
    assert.equal(run.code, 0, `exit code\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);

    assert.equal(hook.hits.length, 1, 'exactly one webhook delivery');
    const hit = hook.hits[0];
    assert.equal(hit.method, 'POST');
    assert.equal(hit.headers['x-wm-event'], 'digest.local');
    const timestamp = hit.headers['x-wm-timestamp'];
    const deliveryId = hit.headers['x-wm-delivery-id'];
    assert.ok(timestamp && deliveryId, 'signed delivery carries timestamp + delivery id');
    const expected = 'sha256=' + createHmac('sha256', SECRET)
      .update(`${timestamp}.${deliveryId}.${hit.body}`).digest('hex');
    assert.equal(hit.headers['x-wm-signature'], expected, 'HMAC signature matches wire contract');

    const payload = JSON.parse(hit.body);
    assert.equal(payload.type, 'digest');
    assert.equal(payload.ruleId, 'to-rule');
    assert.equal(payload.aiSummary, null, 'AI disabled → no summary');
    // sensitivity=high: critical + high kept; medium dropped; stale + severity-less dropped.
    assert.deepEqual(payload.stories.map((s) => s.title), ['Critical event', 'High event']);
    assert.deepEqual(payload.stories[0].sources, ['Reuters', 'AP'], 'source attribution attached');
    assert.ok(!('hash' in payload.stories[0]), 'internal hash stripped from payload');

    const lastSentKey = 'digest:last-sent:v1:local:to-rule:full';
    assert.ok(redis.strings.has(lastSentKey), 'last-sent marker written after delivery');
    assert.ok(redis.strings.has('seed-meta:digest:last-run'), 'heartbeat meta written');
  } finally {
    await redis.close();
    await hook.close();
  }
});

test('2. AI digest: operator Ollama key generates the summary that ships in the payload', async () => {
  const redis = await startMockRedis();
  const hook = await startWebhookReceiver();
  const ollama = await startMockOllama();
  try {
    const nowMs = Date.now();
    seedWindowStories(redis, nowMs);
    const rule = dueRule({ channels: [{ type: 'webhook', url: hook.url }] });
    const run = await runService({
      DIGEST_LOCAL_CONFIG_JSON: configOf(rule),
      UPSTASH_REDIS_REST_URL: redis.url,
      OLLAMA_API_URL: ollama.url,
      DIGEST_LOCAL_ALLOW_PRIVATE_WEBHOOKS: '1',
    });
    assert.equal(run.code, 0, `exit code\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    assert.ok(ollama.hits.length >= 1, 'LLM call went to the operator Ollama endpoint');
    assert.ok(ollama.hits[0].url.endsWith('/v1/chat/completions'), 'OpenAI-compatible endpoint used');
    assert.equal(hook.hits.length, 1);
    const payload = JSON.parse(hook.hits[0].body);
    assert.equal(payload.aiSummary, 'Operator-LLM summary: critical event led the day.');
  } finally {
    await redis.close();
    await hook.close();
    await ollama.close();
  }
});

test('3. AI digest: LLM failure degrades to a summary-less digest, delivery not blocked', async () => {
  const redis = await startMockRedis();
  const hook = await startWebhookReceiver();
  const ollama = await startMockOllama({ fail: true });
  try {
    const nowMs = Date.now();
    seedWindowStories(redis, nowMs);
    const rule = dueRule({ channels: [{ type: 'webhook', url: hook.url }] });
    const run = await runService({
      DIGEST_LOCAL_CONFIG_JSON: configOf(rule),
      UPSTASH_REDIS_REST_URL: redis.url,
      OLLAMA_API_URL: ollama.url,
      DIGEST_LOCAL_ALLOW_PRIVATE_WEBHOOKS: '1',
    });
    assert.equal(run.code, 0, `exit code\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    // callLLM resolves null on all-providers-failed (it does not throw); the
    // failure surfaces both via llm-chain's own log line and the service-layer
    // warn added after the TO report flagged the dead catch path.
    assert.match(run.stdout + run.stderr, /\[llm-chain\] all providers failed/, 'LLM failure is logged');
    assert.match(run.stdout + run.stderr, /\[local-digest\] AI summary unavailable/, 'service-layer degrade warn is logged');
    assert.equal(hook.hits.length, 1, 'digest still delivered');
    assert.equal(JSON.parse(hook.hits[0].body).aiSummary, null);
    assert.ok(redis.strings.has('digest:last-sent:v1:local:to-rule:full'));
  } finally {
    await redis.close();
    await hook.close();
    await ollama.close();
  }
});

test('4. not-due rule: no delivery, no last-sent write, clean exit', async () => {
  const redis = await startMockRedis();
  const hook = await startWebhookReceiver();
  try {
    const nowMs = Date.now();
    seedWindowStories(redis, nowMs);
    const rule = dueRule({
      digestHour: (currentUtcHour() + 6) % 24,
      channels: [{ type: 'webhook', url: hook.url }],
    });
    const run = await runService({
      DIGEST_LOCAL_CONFIG_JSON: configOf(rule),
      UPSTASH_REDIS_REST_URL: redis.url,
      AI_DIGEST_ENABLED: '0',
      DIGEST_LOCAL_ALLOW_PRIVATE_WEBHOOKS: '1',
    });
    assert.equal(run.code, 0, `exit code\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    assert.equal(hook.hits.length, 0, 'no webhook fired outside the scheduled hour');
    assert.match(run.stdout, /sent=0/);
    assert.ok(!redis.strings.has('digest:last-sent:v1:local:to-rule:full'));
  } finally {
    await redis.close();
    await hook.close();
  }
});

test('5. SSRF guard: private webhook target refused without operator opt-out', async () => {
  const redis = await startMockRedis();
  const hook = await startWebhookReceiver();
  try {
    const nowMs = Date.now();
    seedWindowStories(redis, nowMs);
    const rule = dueRule({ channels: [{ type: 'webhook', url: hook.url }] });
    const run = await runService({
      DIGEST_LOCAL_CONFIG_JSON: configOf(rule),
      UPSTASH_REDIS_REST_URL: redis.url,
      AI_DIGEST_ENABLED: '0',
      // DIGEST_LOCAL_ALLOW_PRIVATE_WEBHOOKS defaults to 0 (no opt-out).
    });
    assert.equal(run.code, 0, `exit code\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    assert.equal(hook.hits.length, 0, 'loopback target never receives the POST');
    assert.match(run.stdout, /ssrf|no channel delivered/);
    assert.ok(!redis.strings.has('digest:last-sent:v1:local:to-rule:full'),
      'undelivered rule must not mark itself sent');
  } finally {
    await redis.close();
    await hook.close();
  }
});

test('6. SSRF guard: cloud metadata endpoint stays blocked even with the opt-out', async () => {
  const redis = await startMockRedis();
  try {
    const nowMs = Date.now();
    seedWindowStories(redis, nowMs);
    const rule = dueRule({
      channels: [{ type: 'webhook', url: 'http://169.254.169.254/latest/meta-data' }],
    });
    const run = await runService({
      DIGEST_LOCAL_CONFIG_JSON: configOf(rule),
      UPSTASH_REDIS_REST_URL: redis.url,
      AI_DIGEST_ENABLED: '0',
      DIGEST_LOCAL_ALLOW_PRIVATE_WEBHOOKS: '1',
    });
    assert.equal(run.code, 0, `exit code\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    assert.match(run.stdout, /ssrf|no channel delivered/);
    assert.ok(!redis.strings.has('digest:last-sent:v1:local:to-rule:full'));
  } finally {
    await redis.close();
  }
});

test('7. invalid config (unsupported channel type) aborts the service with exit 1', async () => {
  const redis = await startMockRedis();
  try {
    const rule = dueRule({ channels: [{ type: 'telegram', chatId: '1' }] });
    const run = await runService({
      DIGEST_LOCAL_CONFIG_JSON: configOf(rule),
      UPSTASH_REDIS_REST_URL: redis.url,
    });
    assert.equal(run.code, 1, 'all-or-nothing config contract: bad rule set is fatal');
    assert.match(run.stderr, /invalid digest config/);
    assert.match(run.stderr, /unsupported channel type/);
  } finally {
    await redis.close();
  }
});

test('8. missing config env aborts the service with exit 1', async () => {
  const redis = await startMockRedis();
  try {
    const run = await runService({ UPSTASH_REDIS_REST_URL: redis.url });
    assert.equal(run.code, 1);
    assert.match(run.stderr, /DIGEST_LOCAL_CONFIG/);
  } finally {
    await redis.close();
  }
});

test('9. repeat pass inside the minimum interval does not re-deliver', async () => {
  const redis = await startMockRedis();
  const hook = await startWebhookReceiver();
  try {
    const nowMs = Date.now();
    seedWindowStories(redis, nowMs);
    const rule = dueRule({ channels: [{ type: 'webhook', url: hook.url }] });
    const env = {
      DIGEST_LOCAL_CONFIG_JSON: configOf(rule),
      UPSTASH_REDIS_REST_URL: redis.url,
      AI_DIGEST_ENABLED: '0',
      DIGEST_LOCAL_ALLOW_PRIVATE_WEBHOOKS: '1',
    };
    const first = await runService(env);
    assert.equal(first.code, 0, `first run\n${first.stdout}\n${first.stderr}`);
    assert.equal(hook.hits.length, 1);
    const second = await runService(env);
    assert.equal(second.code, 0, `second run\n${second.stdout}\n${second.stderr}`);
    assert.equal(hook.hits.length, 1, 'last-sent marker suppresses the duplicate');
    assert.match(second.stdout, /sent=0/);
  } finally {
    await redis.close();
    await hook.close();
  }
});

test('10. email channel without RESEND_API_KEY fails soft and does not block the webhook channel', async () => {
  const redis = await startMockRedis();
  const hook = await startWebhookReceiver();
  try {
    const nowMs = Date.now();
    seedWindowStories(redis, nowMs);
    const rule = dueRule({
      channels: [
        { type: 'email', to: 'ops@example.com' },
        { type: 'webhook', url: hook.url },
      ],
    });
    const run = await runService({
      DIGEST_LOCAL_CONFIG_JSON: configOf(rule),
      UPSTASH_REDIS_REST_URL: redis.url,
      AI_DIGEST_ENABLED: '0',
      DIGEST_LOCAL_ALLOW_PRIVATE_WEBHOOKS: '1',
    });
    assert.equal(run.code, 0, `exit code\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    assert.match(run.stdout + run.stderr, /RESEND_API_KEY not set|no_client/);
    assert.equal(hook.hits.length, 1, 'webhook channel still delivered');
    assert.ok(redis.strings.has('digest:last-sent:v1:local:to-rule:full'),
      'one delivered channel is enough to mark the rule sent');
  } finally {
    await redis.close();
    await hook.close();
  }
});
