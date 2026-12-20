import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildLocalDigestWebhookDelivery,
  deliverLocalDigestWebhook,
  signLocalDigestWebhookBody,
  LOCAL_DIGEST_WEBHOOK_EVENT,
} from '../scripts/lib/local-digest-delivery.mjs';

const NOW_MS = Date.UTC(2026, 0, 1, 8, 0, 0);
const PUBLIC_IP = ['93.184.216.34']; // example.org — public, passes the SSRF guard

describe('buildLocalDigestWebhookDelivery', () => {
  it('emits the signed delivery header contract', () => {
    const { body, headers } = buildLocalDigestWebhookDelivery({
      channel: { url: 'https://hooks.example.com/wm', signingSecret: 's3cret' },
      payload: { type: 'digest' },
      deliveryId: 'whd_test',
      nowMs: NOW_MS,
    });
    assert.equal(headers['X-WM-Delivery-Id'], 'whd_test');
    assert.equal(headers['X-WM-Event'], LOCAL_DIGEST_WEBHOOK_EVENT);
    assert.equal(headers['X-WM-Timestamp'], String(Math.floor(NOW_MS / 1000)));
    const expected = signLocalDigestWebhookBody(
      's3cret',
      String(Math.floor(NOW_MS / 1000)),
      'whd_test',
      body,
    );
    assert.equal(headers['X-WM-Signature'], `sha256=${expected}`);
    assert.equal(headers['content-type'], 'application/json');
  });

  it('omits the signature header when no secret is configured', () => {
    const { headers } = buildLocalDigestWebhookDelivery({
      channel: { url: 'https://hooks.example.com/wm' },
      payload: { type: 'digest' },
      deliveryId: 'whd_test',
      nowMs: NOW_MS,
    });
    assert.equal('X-WM-Signature' in headers, false);
    assert.equal(headers['X-WM-Delivery-Id'], 'whd_test');
  });
});

describe('signLocalDigestWebhookBody', () => {
  it('matches the timestamp.deliveryId.body HMAC contract', () => {
    const sig = signLocalDigestWebhookBody('secret', '1700000000', 'whd_1', '{"a":1}');
    assert.equal(typeof sig, 'string');
    assert.equal(sig.length, 64); // hex sha256
    // Deterministic for identical inputs
    assert.equal(sig, signLocalDigestWebhookBody('secret', '1700000000', 'whd_1', '{"a":1}'));
  });
});

describe('deliverLocalDigestWebhook', () => {
  const resolveHostname = async () => PUBLIC_IP;

  it('POSTs the signed body and reports success', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return new Response(null, { status: 200 });
    };
    const result = await deliverLocalDigestWebhook({
      channel: { url: 'https://hooks.example.com/wm', signingSecret: 's3cret' },
      payload: { type: 'digest', stories: [] },
      fetchImpl,
      resolveHostname,
      nowMs: NOW_MS,
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://hooks.example.com/wm');
    assert.equal(calls[0].init.method, 'POST');
    assert.ok(calls[0].init.headers['X-WM-Signature'].startsWith('sha256='));
  });

  it('reports HTTP failures as errors', async () => {
    const fetchImpl = async () => new Response('denied', { status: 410 });
    const result = await deliverLocalDigestWebhook({
      channel: { url: 'https://hooks.example.com/wm' },
      payload: { type: 'digest' },
      fetchImpl,
      resolveHostname,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 410);
    assert.equal(result.error, 'http_410');
  });

  it('fails closed when the SSRF guard blocks the URL', async () => {
    const fetchImpl = async () => { throw new Error('should not be called'); };
    // 127.0.0.1 is private — the guard rejects it before the fetch.
    const result = await deliverLocalDigestWebhook({
      channel: { url: 'https://127.0.0.1/hook' },
      payload: { type: 'digest' },
      fetchImpl,
      resolveHostname: async () => ['127.0.0.1'],
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'ssrf');
  });

  it('allows private targets only with the operator opt-out', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return new Response(null, { status: 200 });
    };
    const result = await deliverLocalDigestWebhook({
      channel: { url: 'http://192.168.1.10/hook' },
      payload: { type: 'digest' },
      fetchImpl,
      allowPrivate: true,
    });
    assert.equal(result.ok, true);
    assert.equal(calls[0].url, 'http://192.168.1.10/hook');
  });

  it('still refuses a metadata-host URL even with the opt-out on', async () => {
    const fetchImpl = async () => { throw new Error('should not be called'); };
    const result = await deliverLocalDigestWebhook({
      channel: { url: 'http://169.254.169.254/latest/meta-data' },
      payload: { type: 'digest' },
      fetchImpl,
      allowPrivate: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'ssrf');
  });
});
