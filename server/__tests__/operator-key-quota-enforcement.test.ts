// @vitest-environment node
//
// TO independent verification for DO-684 (WORLDMONITOR_KEY_QUOTAS) — REST side.
//
// The developer suite (gateway-api-rate-limit.test.ts) STUBS the whole
// api-key-rate-limit module, so it proves the wiring — which rpm/day value
// each branch hands over — but never that an over-quota operator key is
// actually rejected by the real meter. This suite keeps the REAL
// reserveDailyMeter + checkBurst + resolveOperatorKeyQuota and runs them
// against an in-memory Redis pipeline, proving the acceptance criteria end
// to end through the gateway:
//
//   AC1 自建 API 可按 key 配置并执行 rpm/day 限额
//       - a configured `day` rejects requests beyond the cap (429), and the
//         rejected reservation is rolled back (no counter inflation)
//       - per-key isolation: one key's exhaustion does not drain another key
//       - the configured rpm value reaches the REAL checkBurst limiter factory
//       - configured + unconfigured keys coexist: the configured one enforces,
//         the unconfigured one keeps shadow behaviour under the same process
//   AC2 默认（未配置）行为不变
//       - unset / malformed / other-key-only config keeps the legacy
//         1000 rpm + 100000/day circuit breakers in shadow mode
//       - the env var is re-read per request (tighten / relax without restart)
//
// It also verifies per-field enforcement granularity (DO-684 finding F1,
// fixed in PR #21 round 2):
//       - an `mcpDay`-only configured key keeps REST on the legacy shadow
//         behaviour (the config moves only the MCP ceiling);
//       - an `rpm`-only configured key enforces the legacy daily ceiling.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// --- Spy the global fallback layer (edge infra, not the unit under test) ----
const checkEndpointRateLimit = vi.fn().mockResolvedValue(null);
const checkRateLimit = vi.fn().mockResolvedValue(null);
vi.mock("../_shared/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../_shared/rate-limit")>();
  return {
    ...actual,
    checkEndpointRateLimit: (...a: unknown[]) => checkEndpointRateLimit(...a),
    checkRateLimit: (...a: unknown[]) => checkRateLimit(...a),
  };
});

const checkEntitlementDetailed = vi.fn().mockResolvedValue({ response: null, entitlements: null });
const getEntitlements = vi.fn().mockResolvedValue(null);
vi.mock("../_shared/entitlement-check", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../_shared/entitlement-check")>();
  return {
    ...actual,
    checkEntitlementDetailed: (...a: unknown[]) => checkEntitlementDetailed(...a),
    getEntitlements: (...a: unknown[]) => getEntitlements(...a),
  };
});

const resolveClerkSession = vi.fn();
vi.mock("../_shared/auth-session", () => ({
  resolveClerkSession: (...a: unknown[]) => resolveClerkSession(...a),
}));

const validateApiKey = vi.fn();
vi.mock("../../api/_api-key.js", async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  USER_API_KEY_GATEWAY_VALIDATION_ERROR: "User API key requires gateway validation",
  validateApiKey: (...a: unknown[]) => validateApiKey(...a),
}));

const deliverUsageEvents = vi.fn().mockResolvedValue(undefined);
vi.mock("../_shared/usage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../_shared/usage")>();
  return {
    ...actual,
    deliverUsageEvents: (...a: unknown[]) => deliverUsageEvents(...a),
  };
});

// In-memory stand-in for the Redis REST pipeline the gateway hands to the
// REAL reserveDailyMeter (INCR + EXPIRE up front, DECR on rollback).
const redisStore = new Map<string, number>();
const runRedisPipeline = vi.fn(async (commands: Array<Array<string | number>>) =>
  commands.map((cmd) => {
    const [name, key] = cmd as [string, string];
    switch (name.toUpperCase()) {
      case "INCR": {
        const next = (redisStore.get(key) ?? 0) + 1;
        redisStore.set(key, next);
        return { result: next };
      }
      case "DECR": {
        const next = (redisStore.get(key) ?? 0) - 1;
        redisStore.set(key, next);
        return { result: next };
      }
      case "EXPIRE":
      case "EXPIREAT":
        return { result: 1 };
      case "GET":
        return { result: redisStore.get(key) ?? null };
      default:
        return { result: null };
    }
  }),
);
const cachedFetchJson = vi.fn();
vi.mock("../_shared/redis", async (importOriginal) => ({
  ...await importOriginal<typeof import("../_shared/redis")>(),
  cachedFetchJson: (...a: unknown[]) => cachedFetchJson(...a),
  runRedisPipeline: (...a: unknown[]) => runRedisPipeline(...a),
}));

// WRAP (not replace) the real burst limiter: the spy records which perMinute
// the gateway passes in, while the real checkBurst logic still runs. Without
// Upstash env the real limiter is absent and checkBurst returns ok:null, in
// which case the gateway still runs the daily meter — exactly the path under
// test here.
const checkBurstSpy = vi.fn();
vi.mock("../_shared/api-key-rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../_shared/api-key-rate-limit")>();
  return {
    ...actual,
    checkBurst: (perMinute: number, identity: string) => {
      checkBurstSpy(perMinute, identity);
      return actual.checkBurst(perMinute, identity);
    },
  };
});

// NOTE: ../_shared/operator-key-quota and ../_shared/high-usage-alarm are
// deliberately NOT mocked — the real resolver and the real daily meter are
// the units under verification here.
import { createDomainGateway } from "../gateway";
import { apiKeyDailyKey } from "../_shared/api-key-rate-limit";
import { OPERATOR_KEY_DAILY_CEILINGS } from "../_shared/high-usage-alarm";
import { hashKeySync } from "../_shared/usage-identity";

const FEED_PATH = "/api/news/v1/list-feed-digest";
const LEGACY_RPM = 1000; // ENTERPRISE_API_RATE_LIMIT
const LEGACY_DAY = OPERATOR_KEY_DAILY_CEILINGS.restRequests; // 100_000

function makeGateway(handlerCalls: { count: number }) {
  return createDomainGateway([
    {
      method: "GET",
      path: FEED_PATH,
      handler: async () => {
        handlerCalls.count += 1;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    },
  ]);
}

function enterpriseRequest(key: string) {
  return new Request(`https://www.worldmonitor.app${FEED_PATH}`, {
    method: "GET",
    headers: { "X-WorldMonitor-Key": key },
  });
}

function dailyStoreKey(operatorKey: string) {
  return apiKeyDailyKey(hashKeySync(operatorKey));
}

function seedDailyCount(operatorKey: string, count: number) {
  redisStore.set(dailyStoreKey(operatorKey), count);
}

function setQuotas(raw: string | undefined) {
  if (raw === undefined) delete process.env.WORLDMONITOR_KEY_QUOTAS;
  else process.env.WORLDMONITOR_KEY_QUOTAS = raw;
}

const ctx = { waitUntil: () => {} };
const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  redisStore.clear();
  checkEndpointRateLimit.mockReset().mockResolvedValue(null);
  checkRateLimit.mockReset().mockResolvedValue(null);
  checkEntitlementDetailed.mockReset().mockResolvedValue({ response: null, entitlements: null });
  getEntitlements.mockReset().mockResolvedValue(null);
  resolveClerkSession.mockReset().mockResolvedValue(null);
  deliverUsageEvents.mockReset().mockResolvedValue(undefined);
  cachedFetchJson.mockReset().mockImplementation(async (_key, _ttl, fetcher) => fetcher());
  checkBurstSpy.mockClear();
  validateApiKey.mockReset().mockImplementation(async (request: Request) => ({
    valid: true,
    required: true,
    kind: "enterprise",
    credential: request.headers.get("X-WorldMonitor-Key"),
  }));
  // Shadow mode by default, and no Upstash: the real checkBurst answers
  // ok:null so the daily meter is the layer under test.
  delete process.env.API_RATE_LIMIT_ENFORCE;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.WORLDMONITOR_KEY_QUOTAS;
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
});

describe("AC1: a configured operator key is enforced at its own rpm/day limits", () => {
  test("configured day cap: requests beyond the cap get 429, the handler never runs, and the rejected reservation rolls back", async () => {
    setQuotas('{"key-a":{"day":2}}');
    const calls = { count: 0 };
    const gateway = makeGateway(calls);

    const first = await gateway(enterpriseRequest("key-a"), ctx);
    const second = await gateway(enterpriseRequest("key-a"), ctx);
    const third = await gateway(enterpriseRequest("key-a"), ctx);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
    const body = await third.json();
    expect(body).toMatchObject({
      error: "Daily request limit reached",
      plan: "enterprise",
      limit: 2,
      limit_type: "daily",
    });
    // Enterprise is the top tier: the informative upgrade link is omitted.
    expect(body.upgrade_url).toBeUndefined();
    expect(third.headers.get("Retry-After")).toBeTruthy();
    expect(calls.count).toBe(2);
    // The over-limit reservation was rolled back: the counter sits AT the
    // allowance, so repeat 429s do not inflate next day's... window check.
    expect(redisStore.get(dailyStoreKey("key-a"))).toBe(2);

    // A fourth attempt still 429s and still does not leak the counter upward.
    const fourth = await gateway(enterpriseRequest("key-a"), ctx);
    expect(fourth.status).toBe(429);
    expect(redisStore.get(dailyStoreKey("key-a"))).toBe(2);
  });

  test("per-key isolation: exhausting key-a does not drain key-b", async () => {
    setQuotas('{"key-a":{"day":1},"key-b":{"day":5}}');
    const calls = { count: 0 };
    const gateway = makeGateway(calls);

    expect((await gateway(enterpriseRequest("key-a"), ctx)).status).toBe(200);
    expect((await gateway(enterpriseRequest("key-a"), ctx)).status).toBe(429);
    expect((await gateway(enterpriseRequest("key-b"), ctx)).status).toBe(200);
    expect((await gateway(enterpriseRequest("key-b"), ctx)).status).toBe(200);
    expect(calls.count).toBe(3);
    expect(redisStore.get(dailyStoreKey("key-a"))).toBe(1);
    expect(redisStore.get(dailyStoreKey("key-b"))).toBe(2);
  });

  test("the configured rpm reaches the real burst limiter factory; unset fields keep the legacy 1000", async () => {
    const calls = { count: 0 };
    const gateway = makeGateway(calls);

    setQuotas('{"key-rpm":{"rpm":7,"day":100}}');
    await gateway(enterpriseRequest("key-rpm"), ctx);
    expect(checkBurstSpy).toHaveBeenCalledWith(7, hashKeySync("key-rpm"));

    checkBurstSpy.mockClear();
    setQuotas('{"key-day":{"day":100}}');
    await gateway(enterpriseRequest("key-day"), ctx);
    expect(checkBurstSpy).toHaveBeenCalledWith(LEGACY_RPM, hashKeySync("key-day"));

    checkBurstSpy.mockClear();
    setQuotas(undefined);
    await gateway(enterpriseRequest("key-plain"), ctx);
    expect(checkBurstSpy).toHaveBeenCalledWith(LEGACY_RPM, hashKeySync("key-plain"));
  });

  test("configured and unconfigured keys coexist: the configured one enforces while the unconfigured one stays in shadow", async () => {
    setQuotas('{"key-a":{"day":1}}');
    const calls = { count: 0 };
    const gateway = makeGateway(calls);
    // key-b is NOT configured: seed it AT the legacy 100000/day circuit
    // breaker. With API_RATE_LIMIT_ENFORCE off the legacy behaviour is shadow
    // (served), and only key-a's configured cap may hard-reject.
    seedDailyCount("key-b", LEGACY_DAY);

    expect((await gateway(enterpriseRequest("key-b"), ctx)).status).toBe(200);
    expect((await gateway(enterpriseRequest("key-a"), ctx)).status).toBe(200);
    expect((await gateway(enterpriseRequest("key-a"), ctx)).status).toBe(429);
    expect(calls.count).toBe(2);
  });
});

describe("AC2: unset, malformed or unrelated config keeps the legacy behaviour exactly", () => {
  test("no config: an operator key at the legacy 100000/day ceiling is still shadow-served with the flag off", async () => {
    const calls = { count: 0 };
    const gateway = makeGateway(calls);
    seedDailyCount("key-a", LEGACY_DAY);

    const res = await gateway(enterpriseRequest("key-a"), ctx);
    expect(res.status).toBe(200);
    expect(checkBurstSpy).toHaveBeenCalledWith(LEGACY_RPM, hashKeySync("key-a"));
    expect(calls.count).toBe(1);
  });

  test.each([
    ["not-json", "unparseable JSON"],
    ["[1,2]", "a JSON array"],
    ['{"key-a":{"day":0}}', "an entry whose only field is invalid"],
    ['{"key-a":"oops"}', "a non-object entry"],
  ])("malformed config %s (%s) leaves the key on legacy shadow behaviour", async (raw) => {
    setQuotas(raw);
    const calls = { count: 0 };
    const gateway = makeGateway(calls);
    seedDailyCount("key-a", LEGACY_DAY);

    const res = await gateway(enterpriseRequest("key-a"), ctx);
    expect(res.status).toBe(200);
    expect(checkBurstSpy).toHaveBeenCalledWith(LEGACY_RPM, hashKeySync("key-a"));
  });

  test("a quota for a DIFFERENT key does not affect this key", async () => {
    setQuotas('{"some-other-key":{"day":1}}');
    const calls = { count: 0 };
    const gateway = makeGateway(calls);
    seedDailyCount("key-a", LEGACY_DAY);

    expect((await gateway(enterpriseRequest("key-a"), ctx)).status).toBe(200);
    expect(checkBurstSpy).toHaveBeenCalledWith(LEGACY_RPM, hashKeySync("key-a"));
  });

  test("the env var is re-read per request: tightening, relaxing and removing apply without a restart", async () => {
    setQuotas('{"key-a":{"day":1}}');
    const calls = { count: 0 };
    const gateway = makeGateway(calls);

    expect((await gateway(enterpriseRequest("key-a"), ctx)).status).toBe(200);
    expect((await gateway(enterpriseRequest("key-a"), ctx)).status).toBe(429);

    // Operator removes the override: the legacy 100000/day ceiling governs
    // again and the same key is let back in (1 spent << 100000).
    setQuotas(undefined);
    expect((await gateway(enterpriseRequest("key-a"), ctx)).status).toBe(200);

    // Operator re-pins a higher cap mid-flight: count is 2, cap 3 → one more
    // request passes, the next is rejected.
    setQuotas('{"key-a":{"day":3}}');
    expect((await gateway(enterpriseRequest("key-a"), ctx)).status).toBe(200);
    expect((await gateway(enterpriseRequest("key-a"), ctx)).status).toBe(429);
    expect(calls.count).toBe(3);
  });
});

describe("per-field enforcement granularity (DO-684 finding F1, fixed in PR #21 round 2)", () => {
  test("an mcpDay-only configured key keeps its REST layer on the legacy SHADOW behaviour", async () => {
    setQuotas('{"key-a":{"mcpDay":5}}');
    const calls = { count: 0 };
    const gateway = makeGateway(calls);
    seedDailyCount("key-a", LEGACY_DAY);

    // No REST field configured → REST enforcement stays off; the key sails
    // past the legacy 100000/day circuit breaker in shadow mode, exactly like
    // an unconfigured key. The mcpDay value only moves the MCP ceiling.
    const res = await gateway(enterpriseRequest("key-a"), ctx);
    expect(res.status).toBe(200);
    expect(calls.count).toBe(1);
  });

  test("an mcpDay-only configured key still gets the legacy ENFORCED breaker when API_RATE_LIMIT_ENFORCE is on", async () => {
    setQuotas('{"key-a":{"mcpDay":5}}');
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    const calls = { count: 0 };
    const gateway = makeGateway(calls);
    seedDailyCount("key-a", LEGACY_DAY);

    // The mcpDay-only config must not change REST at all: with the global
    // enforce flag on, the legacy 100000/day breaker blocks as it would for
    // any unconfigured key.
    const res = await gateway(enterpriseRequest("key-a"), ctx);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({
      error: "Daily request limit reached",
      limit: LEGACY_DAY,
      limit_type: "daily",
    });
    expect(calls.count).toBe(0);
  });

  test("an rpm-only configured key enforces the legacy daily ceiling even with the global flag off", async () => {
    setQuotas('{"key-a":{"rpm":60}}');
    const calls = { count: 0 };
    const gateway = makeGateway(calls);
    seedDailyCount("key-a", LEGACY_DAY);

    expect((await gateway(enterpriseRequest("key-a"), ctx)).status).toBe(429);
    expect(calls.count).toBe(0);
  });
});
