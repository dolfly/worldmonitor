#!/usr/bin/env node
/**
 * Self-hosted alert digest service (DO-682 · R5).
 *
 * Replaces the hosted digest cron's Convex dependencies with an
 * operator-authored config file and local webhook/email delivery, while
 * reusing the same Redis story accumulator the app already populates.
 *
 * Env:
 *   DIGEST_LOCAL_CONFIG      path to a JSON config file (see the design doc)
 *   DIGEST_LOCAL_CONFIG_JSON inline JSON config (alternative to the path)
 *   UPSTASH_REDIS_REST_URL   Redis REST proxy (compose: http://redis-rest:80)
 *   UPSTASH_REDIS_REST_TOKEN (compose: REDIS_TOKEN)
 *   SEED_INTERVAL_SECONDS    loop cadence (default 1800)
 *   DIGEST_RUN_ONCE=1        run a single pass and exit (one-shots / tests)
 *   AI_DIGEST_ENABLED=0      disable the AI summary LLM call
 *   RESEND_API_KEY / RESEND_FROM_BRIEF | RESEND_FROM_EMAIL   email channel
 *   OPENROUTER_API_KEY | OLLAMA_API_URL                      AI digest provider
 *   DIGEST_CRON_ENABLED=0    whole-service kill switch
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { loadEnvFile } from './_env-file.mjs';
import { getOptionalUpstashCreds, upstashCommand } from './_upstash-rest.mjs';
import { escapeDigestText } from './_digest-markdown.mjs';
import {
  isLocalDigestDue,
  parseLocalDigestConfig,
} from './lib/local-digest-config.mjs';
import {
  attachLocalDigestSources,
  readLocalDigestStories,
  LOCAL_DIGEST_LOOKBACK_MS,
} from './lib/local-digest-story.mjs';
import { deliverLocalDigest } from './lib/local-digest-delivery.mjs';

loadEnvFile(import.meta.url);

const require = createRequire(import.meta.url);
const { callLLM } = require('./lib/llm-chain.cjs');
const { normalizeResendSender } = require('./lib/resend-from.cjs');

const DIGEST_CRON_ENABLED = process.env.DIGEST_CRON_ENABLED !== '0';
const AI_DIGEST_ENABLED = process.env.AI_DIGEST_ENABLED !== '0';
const RUN_ONCE = process.env.DIGEST_RUN_ONCE === '1';

const LAST_SENT_KEY_PREFIX = 'digest:last-sent:v1:local';
const LAST_RUN_META_KEY = 'seed-meta:digest:last-run';
const LAST_RUN_TTL_SECONDS = 7 * 24 * 60 * 60;

// ── Body builders ─────────────────────────────────────────────────────────────

function formatStoriesPlain(stories, nowMs) {
  if (!stories.length) return null;
  const dateStr = new Intl.DateTimeFormat('en-US', {
    month: 'long', day: 'numeric', year: 'numeric',
  }).format(new Date(nowMs));
  const lines = [`World Monitor digest — ${dateStr}`, ''];
  const buckets = { critical: [], high: [], medium: [] };
  for (const story of stories) {
    const bucket = buckets[story.severity] ?? buckets.high;
    bucket.push(story);
  }
  for (const [level, items] of Object.entries(buckets)) {
    if (items.length === 0) continue;
    lines.push(`${level.toUpperCase()} (${items.length})`);
    for (const item of items) {
      const src = item.sources?.length
        ? ` [${item.sources.slice(0, 3).join(', ')}${item.sources.length > 3 ? ` +${item.sources.length - 3}` : ''}]`
        : '';
      const title = escapeDigestText(item.title, 'plain');
      lines.push(`  • ${title}${src}`);
      if (item.link) lines.push(`    ${item.link}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

async function generateAiSummary(stories, rule) {
  if (!AI_DIGEST_ENABLED) return null;
  if (rule.aiDigestEnabled === false) return null;
  const headlines = stories.slice(0, 10).map((s) => `- [${s.severity}] ${s.title}`).join('\n');
  const systemPrompt = [
    'You are the World Monitor digest editor. Summarize the day\'s monitored events',
    'in 2-4 concise sentences for an operator digest. Lead with the single most',
    'important development. Do not invent facts; only use the headlines provided.',
  ].join(' ');
  const userPrompt = `Headlines:\n${headlines}\n\nSummary:`;
  try {
    const text = await callLLM(systemPrompt, userPrompt, { maxTokens: 500, temperature: 0.3 });
    if (typeof text !== 'string' || text.trim().length === 0) {
      // callLLM returns null (never throws) when every provider is missing a
      // key or fails; surface it at the service layer so a self-hoster can see
      // why the digest shipped without an executive summary.
      console.warn('[local-digest] AI summary unavailable — no LLM provider key or all providers failed');
      return null;
    }
    return text.trim();
  } catch (err) {
    console.warn(`[local-digest] AI summary failed: ${err?.message ?? err}`);
    return null;
  }
}

// ── One pass ──────────────────────────────────────────────────────────────────

async function runPass(nowMs, { config, command, emailClient, resendFrom }) {
  let sentCount = 0;
  const errors = [];
  for (const rule of config.rules) {
    try {
      const lastSentKey = `${LAST_SENT_KEY_PREFIX}:${rule.id}:${rule.variant}`;
      let lastSentAt = null;
      try {
        const raw = await command(['GET', lastSentKey]);
        const parsed = Number.parseInt(raw?.result, 10);
        if (Number.isFinite(parsed)) lastSentAt = parsed;
      } catch {
        // treat a lookup failure as "never sent"; isDue falls to the hour gate
      }

      if (!isLocalDigestDue(rule, lastSentAt, nowMs)) continue;

      const windowStart = lastSentAt === null ? nowMs - LOCAL_DIGEST_LOOKBACK_MS : lastSentAt;
      const stories = await readLocalDigestStories({
        variant: rule.variant,
        lang: rule.lang,
        sensitivity: rule.sensitivity,
        windowStartMs: windowStart,
        nowMs,
        command,
      });
      if (stories === null) {
        errors.push(`rule=${rule.id}: story read failed`);
        continue;
      }
      if (stories.length === 0) {
        console.log(`[local-digest] no stories in window for ${rule.id} (${rule.variant})`);
        continue;
      }

      await attachLocalDigestSources(stories, command);
      const aiSummary = await generateAiSummary(stories, rule);
      const subject = `World Monitor digest — ${new Intl.DateTimeFormat('en-US', {
        month: 'short', day: 'numeric',
      }).format(new Date(nowMs))}`;
      const text = formatStoriesPlain(stories, nowMs);
      const payload = {
        type: 'digest',
        ruleId: rule.id,
        name: rule.name,
        variant: rule.variant,
        sensitivity: rule.sensitivity,
        generatedAt: new Date(nowMs).toISOString(),
        aiSummary,
        stories: stories.map(({ hash: _hash, ...rest }) => rest),
      };

      const results = await deliverLocalDigest({
        channels: rule.channels,
        payload,
        subject,
        text,
        from: resendFrom,
        emailClient,
        allowPrivateWebhooks: process.env.DIGEST_LOCAL_ALLOW_PRIVATE_WEBHOOKS === '1',
        nowMs,
      });
      for (const result of results) {
        console.log(
          `[local-digest] ${rule.id} ${result.channelType}: `
          + `${result.ok ? 'ok' : `failed (${result.error ?? result.reason ?? 'unknown'})`}`,
        );
      }
      const delivered = results.some((r) => r.ok);
      if (delivered) {
        await command(['SET', lastSentKey, String(nowMs)]);
        sentCount += 1;
      } else {
        errors.push(`rule=${rule.id}: no channel delivered`);
      }
    } catch (err) {
      errors.push(`rule=${rule.id}: ${err?.message ?? err}`);
      console.warn(`[local-digest] rule ${rule.id} failed:`, err);
    }
  }

  const meta = {
    fetchedAt: Date.now(),
    recordCount: 1,
    status: errors.length > 0 ? 'error' : 'ok',
    sentCount,
    startedAt: nowMs,
    durationMs: Math.max(0, Date.now() - nowMs),
    ...(errors.length > 0 ? { errorReason: errors.join('; ').slice(0, 240) } : {}),
  };
  try {
    await command(['SET', LAST_RUN_META_KEY, JSON.stringify(meta), 'EX', String(LAST_RUN_TTL_SECONDS)]);
  } catch (err) {
    console.warn(`[local-digest] last-run meta write failed: ${err?.message ?? err}`);
  }
  return { sentCount, errors };
}

// ── Config loading ────────────────────────────────────────────────────────────

function loadConfig() {
  const inline = (process.env.DIGEST_LOCAL_CONFIG_JSON ?? '').trim();
  const path = (process.env.DIGEST_LOCAL_CONFIG ?? '').trim();
  let text;
  if (inline) {
    text = inline;
  } else if (path) {
    text = readFileSync(path, 'utf8');
  } else {
    throw new Error(
      'DIGEST_LOCAL_CONFIG (path) or DIGEST_LOCAL_CONFIG_JSON (inline) is required',
    );
  }
  const { rules, violations } = parseLocalDigestConfig(text);
  if (violations.length > 0) {
    throw new Error(`invalid digest config:\n  - ${violations.join('\n  - ')}`);
  }
  return { rules };
}

// ── Entry ─────────────────────────────────────────────────────────────────────

async function main() {
  if (!DIGEST_CRON_ENABLED) {
    console.log('[local-digest] DIGEST_CRON_ENABLED=0 — skipping run');
    process.exit(0);
  }
  const config = loadConfig();

  const creds = getOptionalUpstashCreds();
  if (!creds) {
    throw new Error('UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not set');
  }
  const command = (args) => upstashCommand(creds, args);

  let emailClient = null;
  if (process.env.RESEND_API_KEY) {
    const { Resend } = require('resend');
    emailClient = new Resend(process.env.RESEND_API_KEY);
  }
  const resendFrom = normalizeResendSender(
    process.env.RESEND_FROM_BRIEF ?? process.env.RESEND_FROM_EMAIL,
    'WorldMonitor Digest',
  ) ?? 'WorldMonitor Digest <digest@worldmonitor.local>';

  const intervalMs = (() => {
    const raw = Number.parseInt(process.env.SEED_INTERVAL_SECONDS ?? '', 10);
    return Number.isFinite(raw) && raw > 0 ? raw * 1000 : 1800 * 1000;
  })();

  const tick = async () => {
    const nowMs = Date.now();
    console.log('[local-digest] pass start:', new Date(nowMs).toISOString());
    const { sentCount, errors } = await runPass(nowMs, { config, command, emailClient, resendFrom });
    console.log(`[local-digest] pass done: sent=${sentCount} errors=${errors.length}`);
  };

  // Long-running cron service: register graceful shutdown handlers so `docker
  // stop` / SIGTERM exits cleanly instead of dying mid-pass. Also the
  // terminal-marker contract the Railway diagnostic uses to vouch a run.
  let interval = null;
  const shutdown = (signal) => {
    console.log(`[local-digest] ${signal} received — shutting down`);
    if (interval) clearInterval(interval);
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await tick();
  if (RUN_ONCE) {
    process.exit(0);
  }
  console.log(`[local-digest] next pass in ${Math.round(intervalMs / 1000)}s`);
  interval = setInterval(tick, intervalMs);
}

main().catch((err) => {
  console.error('[local-digest] fatal:', err?.message ?? err);
  process.exit(1);
});
