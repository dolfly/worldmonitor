/**
 * Delivery for the self-hosted digest-notifications service (DO-682 · R5).
 * Two channels only — webhook and email — the two the audit scoped for local
 * delivery. Webhook goes through the existing SSRF guard + HMAC signing
 * helpers (the same contract the hosted relay produces); email goes through
 * the shared Resend helper (operator's own RESEND_API_KEY).
 *
 * Every function returns a result object instead of throwing, so a single
 * failed channel never aborts the whole run.
 */

import { createHmac, randomUUID } from 'node:crypto';

import {
  BLOCKED_METADATA_HOSTNAMES,
  SSRF_BLOCKED_ERROR_CODE,
  assertNotificationWebhookDeliveryUrlSafe,
  postJsonWithPinnedAddress,
} from './notification-webhook-ssrf.cjs';
import { buildWebhookDeliveryHeaders } from './notification-webhook-signing.cjs';
import { sendResendEmail } from './resend-send.cjs';

export const LOCAL_DIGEST_WEBHOOK_EVENT = 'digest.local';
export const LOCAL_DIGEST_WEBHOOK_DEADLINE_MS = 15_000;

/**
 * Build the webhook delivery body + signed headers for one rule.
 *
 * @param {object} opts
 * @param {{ url: string, signingSecret?: string }} opts.channel
 * @param {object} opts.payload - the JSON payload that will be POSTed
 * @param {string} [opts.deliveryId]
 * @param {number} [opts.nowMs]
 * @returns {{ body: string, headers: Record<string, string> }}
 */
export function buildLocalDigestWebhookDelivery({
  channel,
  payload,
  deliveryId = randomUUID(),
  nowMs = Date.now(),
}) {
  const body = JSON.stringify(payload);
  const signed = buildWebhookDeliveryHeaders({
    body,
    eventType: LOCAL_DIGEST_WEBHOOK_EVENT,
    secret: typeof channel.signingSecret === 'string' && channel.signingSecret.length > 0
      ? channel.signingSecret
      : null,
    nowMs,
    deliveryId,
  });
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'user-agent': 'WorldMonitor-SelfHost-Digest/1.0',
      ...signed,
    },
  };
}

/**
 * Build a per-delivery HMAC-SHA256 signature with the `timestamp.deliveryId.body`
 * contract shared by the hosted webhook producers. Exported for tests that pin
 * the wire format.
 */
export function signLocalDigestWebhookBody(secret, timestamp, deliveryId, body) {
  return createHmac('sha256', secret).update(`${timestamp}.${deliveryId}.${body}`).digest('hex');
}

/**
 * Minimal URL-shape gate for the operator opt-out path. Unlike the hosted
 * gate, http is allowed (internal services are commonly plain HTTP) and
 * private/reserved hostnames are allowed (the point of the opt-out). The
 * metadata-host denylist is still enforced: a metadata endpoint is never a
 * legitimate webhook target, even for a self-hosting operator.
 */
function blockedLocalWebhookUrlReason(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return 'Webhook URL is not a valid URL';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return 'Webhook URL must use http or https';
  }
  if (BLOCKED_METADATA_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
    return 'Webhook URL must not point to a metadata endpoint';
  }
  return null;
}

/**
 * Deliver one webhook. Never throws.
 *
 * `allowPrivate` is an explicit operator opt-out for the self-hosted service:
 * a single-tenant install's own admin may legitimately point a rule at an
 * internal webhook endpoint on a private network (e.g. a LAN service), which
 * the hosted SSRF guard would reject. It still runs the URL-shape gate
 * (`blockedLocalWebhookUrlReason`) so a metadata-host / non-http(s) URL is
 * refused even with the opt-out on.
 *
 * @param {object} opts
 * @param {{ url: string, signingSecret?: string }} opts.channel
 * @param {object} opts.payload
 * @param {(url: string, init: object) => Promise<Response>} [opts.fetchImpl] - test seam
 * @param {Function} [opts.resolveHostname] - test seam for the SSRF guard
 * @param {boolean} [opts.allowPrivate] - allow private/reserved target addresses
 * @returns {Promise<{ ok: boolean, status: number, error?: string }>}
 */
export async function deliverLocalDigestWebhook({
  channel,
  payload,
  fetchImpl,
  resolveHostname,
  allowPrivate = false,
  nowMs = Date.now(),
}) {
  const deliveryId = randomUUID();
  try {
    if (allowPrivate) {
      // Keep the URL-shape gate (scheme + metadata-host denylist), skip only
      // the private/reserved-address resolution check.
      const urlError = blockedLocalWebhookUrlReason(channel.url);
      if (urlError) return { ok: false, status: 0, error: 'ssrf' };
      const { body, headers } = buildLocalDigestWebhookDelivery({ channel, payload, deliveryId, nowMs });
      const response = fetchImpl
        ? await fetchImpl(channel.url, { method: 'POST', headers, body })
        : await fetch(channel.url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(LOCAL_DIGEST_WEBHOOK_DEADLINE_MS),
        });
      return response.ok
        ? { ok: true, status: response.status }
        : { ok: false, status: response.status, error: `http_${response.status}` };
    }

    const { url, resolvedAddresses } = await assertNotificationWebhookDeliveryUrlSafe(
      channel.url,
      resolveHostname,
    );
    const { body, headers } = buildLocalDigestWebhookDelivery({ channel, payload, deliveryId, nowMs });
    const response = fetchImpl
      ? await fetchImpl(url.href, { method: 'POST', headers, body })
      : await postJsonWithPinnedAddress(url, body, headers, resolvedAddresses);
    return response.ok
      ? { ok: true, status: response.status }
      : { ok: false, status: response.status, error: `http_${response.status}` };
  } catch (error) {
    if (error?.code === SSRF_BLOCKED_ERROR_CODE) {
      return { ok: false, status: 0, error: 'ssrf' };
    }
    return { ok: false, status: 0, error: error?.message ? String(error.message).slice(0, 160) : 'delivery_error' };
  }
}

/**
 * Deliver one email through the shared Resend helper. Returns the helper's
 * result verbatim so the caller's log is uniform.
 *
 * @param {object} opts
 * @param {{ emails: { send: Function } } | null} opts.client - a Resend instance, or null
 * @param {{ to: string }} opts.channel
 * @param {string} opts.subject
 * @param {string} opts.text
 * @param {string} [opts.html]
 * @param {string} opts.from
 * @returns {Promise<{ ok: boolean, reason?: string, id?: string | null }>}
 */
export async function deliverLocalDigestEmail({ client, channel, subject, text, html, from }) {
  return sendResendEmail(client, {
    from,
    to: channel.to,
    subject,
    text,
    ...(html ? { html } : {}),
    replyTo: null,
  }, { logPrefix: '[local-digest]' });
}

/**
 * Deliver a built digest payload to every channel of a rule and return
 * per-channel outcomes.
 *
 * @param {object} opts
 * @param {object[]} opts.channels
 * @param {object} opts.payload - shared JSON payload (webhook + email text base)
 * @param {string} opts.subject
 * @param {string} opts.text
 * @param {string} [opts.html]
 * @param {string} opts.from - Resend from address
 * @param {{ emails: { send: Function } } | null} opts.emailClient
 * @param {boolean} [opts.allowPrivateWebhooks] - operator opt-out to allow private webhook targets
 * @returns {Promise<Array<{ channelType: string, ok: boolean, status?: number, error?: string, reason?: string }>>}
 */
export async function deliverLocalDigest({
  channels,
  payload,
  subject,
  text,
  html,
  from,
  emailClient,
  allowPrivateWebhooks = false,
  nowMs = Date.now(),
}) {
  const results = [];
  for (const channel of channels) {
    if (channel.type === 'webhook') {
      const result = await deliverLocalDigestWebhook({
        channel,
        payload,
        allowPrivate: allowPrivateWebhooks,
        nowMs,
      });
      results.push({ channelType: 'webhook', ...result });
    } else if (channel.type === 'email') {
      const result = await deliverLocalDigestEmail({ client: emailClient, channel, subject, text, html, from });
      results.push({ channelType: 'email', ok: result.ok, reason: result.reason ?? (result.ok ? null : 'rejected'), id: result.id });
    } else {
      results.push({ channelType: String(channel?.type ?? 'unknown'), ok: false, error: 'unsupported_channel' });
    }
  }
  return results;
}
