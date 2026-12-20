/**
 * Local alert-digest config for the self-hosted `digest-notifications`
 * service (DO-682 · R5). Replaces the hosted cron's Convex relay
 * (`/relay/digest-rules`) with an operator-authored JSON file mounted into
 * the container.
 *
 * The shape below mirrors the digest-rule fields the hosted cron consumes
 * (scripts/seed-digest-notifications.mjs: `variant`, `lang`, `digestMode`,
 * `digestHour`, `digestTimezone`, `sensitivity`, `channels`,
 * `aiDigestEnabled`), minus the per-user account model: a local rule is
 * self-contained — its `channels` embed the webhook URL / email address that
 * the hosted path would have resolved through Convex `/relay/channels`.
 *
 * This module is pure: no process.env reads, no I/O, no side effects. It is
 * unit-tested in tests/local-digest-config.test.mjs.
 */

export const LOCAL_DIGEST_VARIANTS = Object.freeze([
  'full',
  'tech',
  'finance',
  'happy',
  'commodity',
  'energy',
]);
export const LOCAL_DIGEST_SENSITIVITIES = Object.freeze(['all', 'high', 'critical']);
export const LOCAL_DIGEST_MODES = Object.freeze(['daily', 'twice_daily', 'weekly']);
// Self-host delivers only the two channels this service implements locally.
// The hosted ladder's telegram/slack/discord/teams/notion/web_push are not
// reproducible without their cloud relays, so they are rejected at load.
export const LOCAL_DIGEST_CHANNEL_TYPES = Object.freeze(['webhook', 'email']);

export const LOCAL_DIGEST_DEFAULTS = Object.freeze({
  variant: 'full',
  lang: 'en',
  digestMode: 'daily',
  digestHour: 8,
  digestTimezone: 'UTC',
  sensitivity: 'high',
  aiDigestEnabled: true,
});

/** Operator self-host is the paid tier: no free ladder to clamp against. */
export const LOCAL_ALERT_MAX_COUNTRIES = 50;
export const LOCAL_ALERT_MAX_BEATS = 20;
export const LOCAL_ALERT_MAX_CHANNELS = 8;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const RULE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate an IANA timezone string without throwing. `Intl` is available in
 * every supported Node runtime and rejects unknown zones with a RangeError.
 */
function isValidTimezone(value) {
  if (!isNonEmptyString(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * @typedef {{
 *   type: 'webhook',
 *   url: string,
 *   signingSecret?: string,
 * }} LocalWebhookChannel
 * @typedef {{
 *   type: 'email',
 *   to: string,
 * }} LocalEmailChannel
 * @typedef {LocalWebhookChannel | LocalEmailChannel} LocalDigestChannel
 */

/**
 * Validate one channel object and return a list of violations. Empty list =
 * valid.
 * @param {unknown} raw
 * @param {number} index - channel position within the rule, for messages
 * @returns {string[]}
 */
export function listChannelViolations(raw, index = 0) {
  const at = (msg) => `channels[${index}]: ${msg}`;
  if (!isPlainObject(raw)) return [at('must be an object')];
  const type = raw.type;
  if (type === 'webhook') {
    const violations = [];
    if (!isNonEmptyString(raw.url)) violations.push(at('webhook channel requires a "url" string'));
    if (raw.signingSecret !== undefined && typeof raw.signingSecret !== 'string') {
      violations.push(at('webhook "signingSecret" must be a string when present'));
    }
    return violations;
  }
  if (type === 'email') {
    if (!isNonEmptyString(raw.to) || !EMAIL_RE.test(raw.to)) {
      return [at('email channel requires a valid "to" address')];
    }
    return [];
  }
  return [at(`unsupported channel type ${JSON.stringify(type)} (expected webhook|email)`)];
}

/**
 * Validate one rule object. Returns a list of human-readable violations.
 * @param {unknown} raw
 * @param {number} index - rule position within the config, for messages
 * @returns {string[]}
 */
export function listRuleViolations(raw, index = 0) {
  const at = (msg) => `rules[${index}]: ${msg}`;
  const violations = [];
  if (!isPlainObject(raw)) return [at('must be an object')];

  if (!isNonEmptyString(raw.id) || !RULE_ID_RE.test(raw.id)) {
    violations.push(at('"id" is required and must match /[A-Za-z0-9][A-Za-z0-9._-]{0,63}/'));
  }

  if (raw.variant !== undefined && !LOCAL_DIGEST_VARIANTS.includes(raw.variant)) {
    violations.push(at(`"variant" must be one of: ${LOCAL_DIGEST_VARIANTS.join(', ')}`));
  }
  if (raw.lang !== undefined && !isNonEmptyString(raw.lang)) {
    violations.push(at('"lang" must be a non-empty string'));
  }
  if (raw.digestMode !== undefined && !LOCAL_DIGEST_MODES.includes(raw.digestMode)) {
    violations.push(at(`"digestMode" must be one of: ${LOCAL_DIGEST_MODES.join(', ')}`));
  }
  if (raw.sensitivity !== undefined && !LOCAL_DIGEST_SENSITIVITIES.includes(raw.sensitivity)) {
    violations.push(at(`"sensitivity" must be one of: ${LOCAL_DIGEST_SENSITIVITIES.join(', ')}`));
  }
  if (
    raw.digestHour !== undefined
    && !(Number.isInteger(raw.digestHour) && raw.digestHour >= 0 && raw.digestHour <= 23)
  ) {
    violations.push(at('"digestHour" must be a whole number from 0 to 23'));
  }
  if (raw.digestTimezone !== undefined && !isValidTimezone(raw.digestTimezone)) {
    violations.push(at('"digestTimezone" must be a valid IANA timezone such as "UTC" or "Asia/Shanghai"'));
  }
  if (raw.aiDigestEnabled !== undefined && typeof raw.aiDigestEnabled !== 'boolean') {
    violations.push(at('"aiDigestEnabled" must be a boolean when present'));
  }
  if (raw.name !== undefined && !isNonEmptyString(raw.name)) {
    violations.push(at('"name" must be a non-empty string when present'));
  }

  if (raw.countries !== undefined) {
    if (!Array.isArray(raw.countries) || raw.countries.length > LOCAL_ALERT_MAX_COUNTRIES) {
      violations.push(at(`"countries" must be an array of at most ${LOCAL_ALERT_MAX_COUNTRIES} ISO-2 codes`));
    } else if (!raw.countries.every((c) => typeof c === 'string' && COUNTRY_RE.test(c))) {
      violations.push(at('each "countries" entry must be a two-letter uppercase ISO-2 code such as "US"'));
    }
  }

  if (raw.beats !== undefined) {
    if (!Array.isArray(raw.beats) || raw.beats.length > LOCAL_ALERT_MAX_BEATS) {
      violations.push(at(`"beats" must be an array of at most ${LOCAL_ALERT_MAX_BEATS} strings`));
    } else if (!raw.beats.every((b) => isNonEmptyString(b))) {
      violations.push(at('each "beats" entry must be a non-empty string'));
    }
  }

  if (!Array.isArray(raw.channels) || raw.channels.length === 0) {
    violations.push(at('"channels" is required and must be a non-empty array'));
  } else if (raw.channels.length > LOCAL_ALERT_MAX_CHANNELS) {
    violations.push(at(`"channels" must be at most ${LOCAL_ALERT_MAX_CHANNELS} entries`));
  } else {
    raw.channels.forEach((channel, channelIndex) => {
      violations.push(...listChannelViolations(channel, channelIndex));
    });
  }

  return violations;
}

/**
 * Coerce a validated rule into its normalized runtime form.
 * @param {Record<string, unknown>} raw
 * @returns {object}
 */
export function normalizeRule(raw) {
  const rule = {
    id: String(raw.id),
    name: isNonEmptyString(raw.name) ? raw.name : String(raw.id),
    variant: raw.variant ?? LOCAL_DIGEST_DEFAULTS.variant,
    lang: raw.lang ?? LOCAL_DIGEST_DEFAULTS.lang,
    digestMode: raw.digestMode ?? LOCAL_DIGEST_DEFAULTS.digestMode,
    digestHour: raw.digestHour ?? LOCAL_DIGEST_DEFAULTS.digestHour,
    digestTimezone: raw.digestTimezone ?? LOCAL_DIGEST_DEFAULTS.digestTimezone,
    sensitivity: raw.sensitivity ?? LOCAL_DIGEST_DEFAULTS.sensitivity,
    aiDigestEnabled: raw.aiDigestEnabled ?? LOCAL_DIGEST_DEFAULTS.aiDigestEnabled,
    countries: Array.isArray(raw.countries) ? [...new Set(raw.countries)] : [],
    beats: Array.isArray(raw.beats) ? [...new Set(raw.beats)] : [],
    channels: raw.channels.map((channel) => {
      if (channel.type === 'webhook') {
        return {
          type: 'webhook',
          url: channel.url,
          ...(typeof channel.signingSecret === 'string' ? { signingSecret: channel.signingSecret } : {}),
        };
      }
      return { type: 'email', to: channel.to };
    }),
  };
  return rule;
}

/**
 * Parse and validate the operator's local digest config document.
 *
 * @param {string} text - raw JSON document content
 * @returns {{ rules: object[], violations: string[], ids: Set<string> }}
 *   `rules` is only populated when there are no violations (all-or-nothing:
 *   a half-loaded rule set delivering a subset would be a silent partial
 *   outage, the exact failure mode the hosted cron's exit-1 contract guards
 *   against).
 */
export function parseLocalDigestConfig(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    return { rules: [], violations: [`config is not valid JSON: ${err?.message ?? err}`], ids: new Set() };
  }
  if (!isPlainObject(doc) || !Array.isArray(doc.rules)) {
    return { rules: [], violations: ['config must be an object with a "rules" array'], ids: new Set() };
  }

  const violations = [];
  const rules = [];
  const ids = new Set();
  doc.rules.forEach((raw, index) => {
    violations.push(...listRuleViolations(raw, index));
  });

  if (violations.length === 0) {
    for (const raw of doc.rules) {
      if (ids.has(raw.id)) {
        violations.push(`duplicate rule id ${JSON.stringify(raw.id)}`);
      }
      ids.add(raw.id);
      rules.push(normalizeRule(raw));
    }
  }

  if (violations.length > 0) {
    return { rules: [], violations, ids: new Set() };
  }
  return { rules, violations: [], ids };
}

/**
 * Whether a local digest rule is due at `nowMs` given its last-sent
 * timestamp. Mirrors scripts/seed-digest-notifications.mjs::isDue but keys
 * the schedule on the rule (no per-user slot). `lastSentAt === null` means
 * "never sent": the rule is due when its configured local hour matches.
 *
 * @param {{ digestMode?: string, digestHour?: number, digestTimezone?: string }} rule
 * @param {number | null} lastSentAt - epoch ms of the last successful send
 * @param {number} nowMs
 */
export function isLocalDigestDue(rule, lastSentAt, nowMs = Date.now()) {
  const tz = rule.digestTimezone ?? 'UTC';
  const primaryHour = rule.digestHour ?? 8;
  let localHour;
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false }).formatToParts(new Date(nowMs));
    const hourPart = parts.find((p) => p.type === 'hour');
    localHour = hourPart ? Number.parseInt(hourPart.value, 10) : -1;
  } catch {
    localHour = -1;
  }

  const hourMatches = rule.digestMode === 'twice_daily'
    ? localHour === primaryHour || localHour === (primaryHour + 12) % 24
    : localHour === primaryHour;
  if (!hourMatches) return false;
  if (lastSentAt === null || lastSentAt === undefined) return true;

  const minIntervalMs =
    rule.digestMode === 'daily' ? 23 * 3600000
      : rule.digestMode === 'twice_daily' ? 11 * 3600000
        : rule.digestMode === 'weekly' ? 6.5 * 24 * 3600000
          : 0;
  return nowMs - lastSentAt >= minIntervalMs;
}

/**
 * Full operator capabilities for the local ladder. The self-hosted operator
 * is the paid tier, so every sensitivity and digest mode is allowed and the
 * AI digest is enabled; the only clamp is the locally-deliverable channel
 * set (webhook + email), enforced at config validation.
 */
export function resolveLocalAlertCapabilities() {
  return {
    maxCountries: LOCAL_ALERT_MAX_COUNTRIES,
    channels: new Set(LOCAL_DIGEST_CHANNEL_TYPES),
    sensitivities: new Set(LOCAL_DIGEST_SENSITIVITIES),
    digestModes: new Set(LOCAL_DIGEST_MODES),
    aiDigestAccess: true,
    requireCountryScope: false,
    allowUnscopedDigest: true,
  };
}
