import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  isLocalDigestDue,
  listChannelViolations,
  listRuleViolations,
  normalizeRule,
  parseLocalDigestConfig,
  resolveLocalAlertCapabilities,
} from '../scripts/lib/local-digest-config.mjs';

const VALID_CONFIG = {
  rules: [
    {
      id: 'ops-daily',
      name: 'Ops daily brief',
      variant: 'full',
      lang: 'en',
      digestMode: 'daily',
      digestHour: 8,
      digestTimezone: 'UTC',
      sensitivity: 'high',
      countries: ['US', 'CN'],
      aiDigestEnabled: true,
      channels: [
        { type: 'webhook', url: 'https://hooks.example.com/wm', signingSecret: 's3cret' },
        { type: 'email', to: 'ops@example.com' },
      ],
    },
  ],
};

describe('parseLocalDigestConfig', () => {
  it('parses a valid config and normalizes defaults', () => {
    const { rules, violations } = parseLocalDigestConfig(JSON.stringify({
      rules: [{ id: 'a', channels: [{ type: 'webhook', url: 'https://x.example/h' }] }],
    }));
    assert.deepEqual(violations, []);
    assert.equal(rules.length, 1);
    assert.equal(rules[0].variant, 'full');
    assert.equal(rules[0].lang, 'en');
    assert.equal(rules[0].digestMode, 'daily');
    assert.equal(rules[0].digestHour, 8);
    assert.equal(rules[0].digestTimezone, 'UTC');
    assert.equal(rules[0].sensitivity, 'high');
    assert.equal(rules[0].aiDigestEnabled, true);
    assert.deepEqual(rules[0].countries, []);
    assert.deepEqual(rules[0].channels, [{ type: 'webhook', url: 'https://x.example/h' }]);
  });

  it('parses the full valid config', () => {
    const { rules, violations } = parseLocalDigestConfig(JSON.stringify(VALID_CONFIG));
    assert.deepEqual(violations, []);
    assert.equal(rules[0].name, 'Ops daily brief');
    assert.deepEqual(rules[0].countries, ['US', 'CN']);
    assert.deepEqual(rules[0].channels[1], { type: 'email', to: 'ops@example.com' });
  });

  it('rejects invalid JSON', () => {
    const { rules, violations } = parseLocalDigestConfig('{not json');
    assert.deepEqual(rules, []);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /not valid JSON/);
  });

  it('rejects a doc without a rules array', () => {
    const { violations } = parseLocalDigestConfig('{}');
    assert.equal(violations.length, 1);
    assert.match(violations[0], /"rules" array/);
  });

  it('is all-or-nothing: no rules are returned when any rule is invalid', () => {
    const doc = {
      rules: [
        { id: 'good', channels: [{ type: 'email', to: 'a@b.co' }] },
        { id: 'bad', channels: [] },
      ],
    };
    const { rules, violations } = parseLocalDigestConfig(JSON.stringify(doc));
    assert.deepEqual(rules, []);
    assert.ok(violations.some((v) => /"channels" is required/.test(v)));
  });

  it('rejects duplicate rule ids', () => {
    const doc = {
      rules: [
        { id: 'dup', channels: [{ type: 'email', to: 'a@b.co' }] },
        { id: 'dup', channels: [{ type: 'email', to: 'b@c.co' }] },
      ],
    };
    const { violations } = parseLocalDigestConfig(JSON.stringify(doc));
    assert.ok(violations.some((v) => /duplicate rule id/.test(v)));
  });

  it('dedupes countries and beats on normalization', () => {
    const rule = normalizeRule({
      id: 'a',
      countries: ['US', 'US', 'CN'],
      beats: ['cyber', 'cyber'],
      channels: [{ type: 'email', to: 'a@b.co' }],
    });
    assert.deepEqual(rule.countries, ['US', 'CN']);
    assert.deepEqual(rule.beats, ['cyber']);
  });
});

describe('listRuleViolations', () => {
  it('flags unsupported channel types, missing ids, bad ranges', () => {
    const violations = listRuleViolations({
      id: '',
      variant: 'nope',
      digestMode: 'realtime',
      sensitivity: 'medium',
      digestHour: 24,
      channels: [{ type: 'telegram' }],
    }, 0);
    assert.ok(violations.some((v) => v.includes('"id" is required')));
    assert.ok(violations.some((v) => v.includes('"variant" must be one of')));
    assert.ok(violations.some((v) => v.includes('"digestMode" must be one of')));
    assert.ok(violations.some((v) => v.includes('"sensitivity" must be one of')));
    assert.ok(violations.some((v) => v.includes('"digestHour"')));
    assert.ok(violations.some((v) => v.includes('unsupported channel type')));
  });

  it('flags invalid countries', () => {
    const violations = listRuleViolations({
      id: 'a',
      countries: ['us', 'USA'],
      channels: [{ type: 'email', to: 'a@b.co' }],
    }, 0);
    assert.ok(violations.some((v) => v.includes('two-letter uppercase ISO-2')));
  });
});

describe('listChannelViolations', () => {
  it('requires a webhook url', () => {
    assert.equal(listChannelViolations({ type: 'webhook' }, 0).length, 1);
    assert.equal(listChannelViolations({ type: 'webhook', url: 'https://x.example/h' }, 0).length, 0);
  });
  it('requires a valid email address', () => {
    assert.equal(listChannelViolations({ type: 'email', to: 'not-an-email' }, 0).length, 1);
    assert.equal(listChannelViolations({ type: 'email', to: 'a@b.co' }, 0).length, 0);
  });
  it('rejects unknown types', () => {
    assert.equal(listChannelViolations({ type: 'slack' }, 0).length, 1);
  });
});

describe('resolveLocalAlertCapabilities', () => {
  it('grants the full operator ladder', () => {
    const caps = resolveLocalAlertCapabilities();
    assert.equal(caps.requireCountryScope, false);
    assert.equal(caps.aiDigestAccess, true);
    assert.deepEqual([...caps.channels].sort(), ['email', 'webhook']);
    assert.deepEqual([...caps.sensitivities].sort(), ['all', 'critical', 'high']);
    assert.deepEqual([...caps.digestModes].sort(), ['daily', 'twice_daily', 'weekly']);
  });
});

describe('isLocalDigestDue', () => {
  const AT_8_UTC = Date.UTC(2026, 0, 1, 8, 0, 0);
  const AT_9_UTC = Date.UTC(2026, 0, 1, 9, 0, 0);

  it('a never-sent daily rule is due at its configured hour', () => {
    const rule = { digestMode: 'daily', digestHour: 8, digestTimezone: 'UTC' };
    assert.equal(isLocalDigestDue(rule, null, AT_8_UTC), true);
  });

  it('a never-sent rule is not due outside its hour', () => {
    const rule = { digestMode: 'daily', digestHour: 8, digestTimezone: 'UTC' };
    assert.equal(isLocalDigestDue(rule, null, AT_9_UTC), false);
  });

  it('honours the per-mode minimum interval', () => {
    const rule = { digestMode: 'daily', digestHour: 8, digestTimezone: 'UTC' };
    assert.equal(isLocalDigestDue(rule, AT_8_UTC - 23 * 3600000 + 1000, AT_8_UTC), false);
    assert.equal(isLocalDigestDue(rule, AT_8_UTC - 23 * 3600000 - 1000, AT_8_UTC), true);
  });

  it('twice-daily rules are due at both hours', () => {
    const rule = { digestMode: 'twice_daily', digestHour: 8, digestTimezone: 'UTC' };
    assert.equal(isLocalDigestDue(rule, null, AT_8_UTC), true);
    assert.equal(isLocalDigestDue(rule, null, Date.UTC(2026, 0, 1, 20, 0, 0)), true);
    assert.equal(isLocalDigestDue(rule, null, Date.UTC(2026, 0, 1, 12, 0, 0)), false);
  });

  it('an invalid timezone never matches (fails closed)', () => {
    const rule = { digestMode: 'daily', digestHour: 8, digestTimezone: 'Not/AZone' };
    assert.equal(isLocalDigestDue(rule, null, AT_8_UTC), false);
  });
});
