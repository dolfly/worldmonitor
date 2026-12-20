import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BASE_STORY_TRACK_FIELDS } from '../scripts/lib/digest-accumulator-cache.mjs';
import {
  attachLocalDigestSources,
  matchesSensitivity,
  readLocalDigestStories,
} from '../scripts/lib/local-digest-story.mjs';

const NOW_MS = Date.UTC(2026, 0, 2, 0, 0, 0);
const WINDOW_START = NOW_MS - 24 * 60 * 60 * 1000;

function track(fields) {
  // BASE_STORY_TRACK_FIELDS order is the HMGET contract.
  return BASE_STORY_TRACK_FIELDS.map((name) => fields[name] ?? '');
}

function zrangeResult(entries) {
  return { result: entries.flatMap(({ hash, score }) => [hash, String(score)]) };
}

describe('matchesSensitivity', () => {
  it('all matches everything', () => {
    assert.equal(matchesSensitivity('all', 'medium'), true);
  });
  it('high matches high and critical only', () => {
    assert.equal(matchesSensitivity('high', 'high'), true);
    assert.equal(matchesSensitivity('high', 'critical'), true);
    assert.equal(matchesSensitivity('high', 'medium'), false);
  });
  it('critical matches critical only', () => {
    assert.equal(matchesSensitivity('critical', 'critical'), true);
    assert.equal(matchesSensitivity('critical', 'high'), false);
  });
});

describe('readLocalDigestStories', () => {
  const TITLES = {
    h1: 'Critical: port closure',
    h2: 'High: floods in the south',
    h3: 'Medium: minor quake',
  };

  function makeCommand({ withZrange = true } = {}) {
    const calls = [];
    const command = async (args) => {
      calls.push(args);
      if (args[0] === 'ZRANGEBYSCORE') {
        return withZrange
          ? zrangeResult([
            { hash: 'h1', score: 3000 },
            { hash: 'h2', score: 2000 },
            { hash: 'h3', score: 1000 },
          ])
          : { result: null };
      }
      if (args[0] === 'HMGET') {
        const hash = args[1].replace('story:track:v1:', '');
        const rows = {
          h1: { title: TITLES.h1, severity: 'critical', publishedAt: String(NOW_MS - 1000), currentScore: '30', link: 'https://x/1', description: 'desc1', category: 'Maritime' },
          h2: { title: TITLES.h2, severity: 'high', publishedAt: String(NOW_MS - 1000), currentScore: '20', link: 'https://x/2', description: '', category: 'Weather' },
          h3: { title: TITLES.h3, severity: 'medium', publishedAt: String(NOW_MS - 1000), currentScore: '10', link: '', description: '', category: '' },
        };
        return { result: track(rows[hash] ?? {}) };
      }
      throw new Error(`unexpected command ${args[0]}`);
    };
    return { command, calls };
  }

  it('returns stories ranked by score and filtered by sensitivity', async () => {
    const { command } = makeCommand();
    const stories = await readLocalDigestStories({
      variant: 'full', lang: 'en', sensitivity: 'high',
      windowStartMs: WINDOW_START, nowMs: NOW_MS, command,
    });
    assert.equal(stories.length, 2);
    assert.equal(stories[0].hash, 'h1');
    assert.equal(stories[1].hash, 'h2');
    assert.ok(stories.every((s) => s.severity !== 'medium'));
  });

  it('sensitivity "all" includes every severity', async () => {
    const { command } = makeCommand();
    const stories = await readLocalDigestStories({
      variant: 'full', lang: 'en', sensitivity: 'all',
      windowStartMs: WINDOW_START, nowMs: NOW_MS, command,
    });
    assert.equal(stories.length, 3);
  });

  it('drops stale stories past the freshness floor', async () => {
    const { command, calls } = makeCommand();
    // Re-run with a per-story override: h2's publishedAt is very old.
    const original = command;
    const staleCommand = async (args) => {
      if (args[0] === 'HMGET' && args[1] === 'story:track:v1:h2') {
        return { result: track({ title: TITLES.h2, severity: 'high', publishedAt: String(NOW_MS - 3 * 24 * 3600000), currentScore: '20' }) };
      }
      return original(args);
    };
    const stories = await readLocalDigestStories({
      variant: 'full', lang: 'en', sensitivity: 'all',
      windowStartMs: WINDOW_START, nowMs: NOW_MS, command: staleCommand,
    });
    assert.deepEqual(stories.map((s) => s.hash).sort(), ['h1', 'h3']);
    assert.ok(calls.length > 0);
  });

  it('returns null on a malformed accumulator reply', async () => {
    const { command } = makeCommand({ withZrange: false });
    const stories = await readLocalDigestStories({
      variant: 'full', lang: 'en', sensitivity: 'high',
      windowStartMs: WINDOW_START, nowMs: NOW_MS, command,
    });
    assert.equal(stories, null);
  });

  it('returns an empty array for an empty window', async () => {
    const command = async () => ({ result: [] });
    const stories = await readLocalDigestStories({
      variant: 'full', lang: 'en', sensitivity: 'high',
      windowStartMs: WINDOW_START, nowMs: NOW_MS, command,
    });
    assert.deepEqual(stories, []);
  });
});

describe('attachLocalDigestSources', () => {
  it('fills sources and survives a failing SMEMBERS', async () => {
    const command = async (args) => {
      if (args[0] === 'SMEMBERS' && args[1] === 'story:sources:v1:good') {
        return { result: ['Reuters', 'AP'] };
      }
      throw new Error('redis down');
    };
    const stories = [{ hash: 'good', title: 'a' }, { hash: 'bad', title: 'b' }];
    await attachLocalDigestSources(stories, command);
    assert.deepEqual(stories[0].sources, ['Reuters', 'AP']);
    assert.deepEqual(stories[1].sources, []);
  });
});
