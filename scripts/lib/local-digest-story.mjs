/**
 * Story reading + filtering for the self-hosted digest-notifications service
 * (DO-682 · R5). Reads the same `digest:accumulator:v1:<variant>:<lang>` ZSET
 * and `story:track:v1:<hash>` hashes the hosted cron uses (populated by the
 * app's news ingest, server/worldmonitor/news/v1/list-feed-digest.ts), so a
 * local digest covers the same stories the hosted brief would.
 *
 * Unlike the hosted cron this reader does NOT apply the opinion / feel-good /
 * ephemeral-live classifier chain (server/_shared/*-classifier.js): those
 * are hosted-editorial filters and are documented in the design doc as a
 * known v1 simplification. It does apply sensitivity + freshness filtering,
 * exactly like the hosted `buildDigest` read path.
 *
 * All Redis access goes through an injected `command` function (the
 * `upstashCommand` shape from scripts/_upstash-rest.mjs) so the module is
 * unit-testable without a live Redis.
 */

import {
  BASE_STORY_TRACK_FIELDS,
  parseZRangeWithScores,
} from './digest-accumulator-cache.mjs';

export const LOCAL_DIGEST_MAX_ITEMS = 30;
export const LOCAL_DIGEST_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Cap on ZSET members scanned per run — bounds memory + Redis traffic. */
export const LOCAL_DIGEST_ACCUMULATOR_SCAN_LIMIT = 500;

export function matchesSensitivity(ruleSensitivity, severity) {
  if (ruleSensitivity === 'all') return true;
  if (ruleSensitivity === 'high') return severity === 'high' || severity === 'critical';
  return severity === 'critical';
}

/**
 * Read the stories for one rule from Redis and return them ranked by score.
 *
 * @param {object} opts
 * @param {string} opts.variant
 * @param {string} opts.lang
 * @param {string} opts.sensitivity - all | high | critical
 * @param {number} opts.windowStartMs - ZSET score lower bound (epoch ms)
 * @param {(command: string[]) => Promise<{ result: unknown }>} opts.command - single Redis command executor
 * @param {number} [opts.maxItems]
 * @returns {Promise<object[] | null>} null on a transport/shape failure (the
 *   caller bails rather than shipping a partial digest), [] when the window
 *   is empty.
 */
export async function readLocalDigestStories({
  variant,
  lang,
  sensitivity,
  windowStartMs,
  command,
  maxItems = LOCAL_DIGEST_MAX_ITEMS,
}) {
  const accKey = `digest:accumulator:v1:${variant}:${lang}`;
  let zrange;
  try {
    zrange = await command([
      'ZRANGEBYSCORE',
      accKey,
      String(windowStartMs),
      '+inf',
      'WITHSCORES',
      'LIMIT',
      '0',
      String(LOCAL_DIGEST_ACCUMULATOR_SCAN_LIMIT),
    ]);
  } catch {
    return null;
  }
  const entries = parseZRangeWithScores(zrange?.result);
  if (entries === null) return null;
  if (entries.length === 0) return [];

  // READ-time freshness floor: a daily rule (24h window) keeps items up to
  // 48h old; the hosted cron anchors this to the window start the same way.
  const ageCutoffMs = windowStartMs - LOCAL_DIGEST_LOOKBACK_MS;
  const stories = [];
  for (const { hash } of entries) {
    const fields = [...BASE_STORY_TRACK_FIELDS];
    let raw;
    try {
      raw = await command(['HMGET', `story:track:v1:${hash}`, ...fields]);
    } catch {
      continue;
    }
    const flat = raw?.result;
    if (!Array.isArray(flat) || flat.length === 0) continue;

    const track = {};
    for (let i = 0; i < fields.length; i++) {
      const value = flat[i];
      if (typeof value === 'string') track[fields[i]] = value;
    }
    if (!track.title || !track.severity) continue;
    if (!matchesSensitivity(sensitivity, track.severity)) continue;

    const publishedAt = Number.parseInt(track.publishedAt ?? '0', 10);
    if (Number.isFinite(publishedAt) && publishedAt > 0 && publishedAt < ageCutoffMs) continue;

    stories.push({
      hash,
      title: track.title,
      link: track.link ?? '',
      severity: track.severity,
      currentScore: Number.parseInt(track.currentScore ?? '0', 10) || 0,
      description: typeof track.description === 'string' ? track.description : '',
      category: typeof track.category === 'string' ? track.category : '',
    });
  }

  stories.sort((a, b) => b.currentScore - a.currentScore);
  return stories.slice(0, maxItems);
}

/**
 * Fetch source attribution for a ranked story list (one SMEMBERS per story).
 * Fail-soft: a missing/empty set leaves the story's sources empty. The local
 * digest survives a transient Redis error on this optional enrichment.
 *
 * @param {object[]} stories
 * @param {(command: string[]) => Promise<{ result: unknown }>} command
 * @returns {Promise<object[]>} the same story objects, with `sources` filled
 */
export async function attachLocalDigestSources(stories, command) {
  for (const story of stories) {
    story.sources = [];
    try {
      const raw = await command(['SMEMBERS', `story:sources:v1:${story.hash}`]);
      if (Array.isArray(raw?.result)) {
        story.sources = raw.result.filter((s) => typeof s === 'string');
      }
    } catch {
      // optional enrichment — keep the story without sources
    }
  }
  return stories;
}
