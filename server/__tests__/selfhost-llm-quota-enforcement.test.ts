// @vitest-environment node
//
// TO independent verification for DO-683 (SELFHOST_LLM_DAILY_QUOTA).
//
// The developer suite (gateway-direct-llm-quota.test.ts) mocks
// reserveDirectLlmQuota, so it proves the wiring — which limit value each
// branch hands over — but never that an over-quota caller is actually
// rejected. This suite keeps the REAL reserveDirectLlmQuota and runs it
// against an in-memory Redis pipeline, proving the acceptance criteria end
// to end through the gateway:
//
//   AC1 自建可配置 AI 用量上限并生效（超限拒绝）
//       - anonymous per-IP cap rejects beyond the configured quota
//       - `0` denies every anonymous direct-LLM call
//       - per-IP isolation: one IP's exhaustion does not drain another IP
//       - operator-key per-key cap rejects beyond the configured quota,
//         with per-key isolation
//   AC2 配置项可调，默认行为不变
//       - the env var is re-read per request (no restart / rebuild)
//       - unset keeps the built-in 50/day anonymous floor
//       - hosted (non-docker) ignores the variable entirely, even `0`

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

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
// REAL reserveDirectLlmQuota (INCR + EXPIRE up front, DECR on rollback).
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

// NOTE: ../_shared/direct-llm-quota is deliberately NOT mocked — the real
// reserveDirectLlmQuota + resolveSelfHostDirectLlmDailyLimit are the units
// under verification here.
import { createDomainGateway } from "../gateway";
import {
  DIRECT_LLM_UNVERIFIED_DAILY_QUOTA_LIMIT,
  SELFHOST_LLM_DAILY_QUOTA_ENV,
} from "../_shared/direct-llm-quota";

const CLASSIFY_PATH = "/api/intelligence/v1/classify-event";
const COUNTRY_BRIEF_PATH = "/api/intelligence/v1/get-country-intel-brief";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeGateway(handlerCalls: Record<string, number>) {
  return createDomainGateway([
    {
      method: "GET",
      path: CLASSIFY_PATH,
      handler: async () => {
        handlerCalls.classify += 1;
        return json({ ok: true, route: "classify" });
      },
    },
    {
      method: "GET",
      path: COUNTRY_BRIEF_PATH,
      handler: async () => {
        handlerCalls.country += 1;
        return json({ ok: true, route: "country" });
      },
    },
  ]);
}

function req(path: string, init: RequestInit = {}) {
  return new Request(`https://www.worldmonitor.app${path}`, init);
}

function anonymousCountryBrief(ip?: string) {
  return req(`${COUNTRY_BRIEF_PATH}?country_code=US`, {
    headers: ip ? { "X-Real-IP": ip } : {},
  });
}

function stubDockerAnonymousSession() {
  resolveClerkSession.mockResolvedValue(null);
  validateApiKey.mockResolvedValue({ valid: true, required: false, kind: "session" });
}

beforeEach(() => {
  redisStore.clear();
  checkEndpointRateLimit.mockReset().mockResolvedValue(null);
  checkRateLimit.mockReset().mockResolvedValue(null);
  checkEntitlementDetailed.mockReset().mockResolvedValue({ response: null, entitlements: null });
  getEntitlements.mockReset().mockResolvedValue(null);
  resolveClerkSession.mockReset().mockResolvedValue(null);
  validateApiKey.mockReset().mockResolvedValue({
    valid: false,
    required: true,
    error: "API key required",
  });
  deliverUsageEvents.mockReset().mockResolvedValue(undefined);
  cachedFetchJson.mockReset().mockImplementation(async (_key, _ttl, fetcher) => fetcher());
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("AC1: self-host configurable direct-LLM quota rejects beyond the cap", () => {
  test("docker anonymous per-IP cap: requests beyond SELFHOST_LLM_DAILY_QUOTA get 429", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    vi.stubEnv(SELFHOST_LLM_DAILY_QUOTA_ENV, "2");
    stubDockerAnonymousSession();
    const calls = { classify: 0, country: 0 };
    const gateway = makeGateway(calls);

    const first = await gateway(anonymousCountryBrief(), { waitUntil: () => {} });
    const second = await gateway(anonymousCountryBrief(), { waitUntil: () => {} });
    const third = await gateway(anonymousCountryBrief(), { waitUntil: () => {} });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
    expect(await third.json()).toMatchObject({
      error: "Direct LLM daily quota exceeded",
      limit: 2,
    });
    expect(third.headers.get("Retry-After")).toBeTruthy();
    // The rejected request never reached the handler, and its rolled-back
    // reservation did not leak a spent slot into the next window check.
    expect(calls.country).toBe(2);
  });

  test("docker anonymous quota 0 denies every direct-LLM call", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    vi.stubEnv(SELFHOST_LLM_DAILY_QUOTA_ENV, "0");
    stubDockerAnonymousSession();
    const calls = { classify: 0, country: 0 };

    const res = await makeGateway(calls)(anonymousCountryBrief(), { waitUntil: () => {} });

    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({
      error: "Direct LLM daily quota exceeded",
      limit: 0,
    });
    expect(calls.country).toBe(0);
  });

  test("docker anonymous cap is per client IP: exhausting one IP does not drain another", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    vi.stubEnv(SELFHOST_LLM_DAILY_QUOTA_ENV, "1");
    stubDockerAnonymousSession();
    const calls = { classify: 0, country: 0 };
    const gateway = makeGateway(calls);

    const ipAFirst = await gateway(anonymousCountryBrief("203.0.113.10"), { waitUntil: () => {} });
    const ipASecond = await gateway(anonymousCountryBrief("203.0.113.10"), { waitUntil: () => {} });
    const ipBFirst = await gateway(anonymousCountryBrief("203.0.113.20"), { waitUntil: () => {} });

    expect(ipAFirst.status).toBe(200);
    expect(ipASecond.status).toBe(429);
    expect(ipBFirst.status).toBe(200);
    expect(calls.country).toBe(2);
  });

  test("docker operator-key cap is per key: requests beyond the quota get 429, other keys unaffected", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    vi.stubEnv(SELFHOST_LLM_DAILY_QUOTA_ENV, "1");
    resolveClerkSession.mockResolvedValue(null);
    validateApiKey.mockImplementation(async (request: Request) => ({
      valid: true,
      required: true,
      kind: "enterprise",
      credential: request.headers.get("X-WorldMonitor-Key"),
    }));
    const calls = { classify: 0, country: 0 };
    const gateway = makeGateway(calls);
    const classifyWith = (key: string) =>
      gateway(
        req(`${CLASSIFY_PATH}?title=Novel%20headline`, {
          headers: { "X-WorldMonitor-Key": key },
        }),
        { waitUntil: () => {} },
      );

    expect((await classifyWith("operator-key-a")).status).toBe(200);
    const over = await classifyWith("operator-key-a");
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({
      error: "Direct LLM daily quota exceeded",
      limit: 1,
    });
    expect((await classifyWith("operator-key-b")).status).toBe(200);
    expect(calls.classify).toBe(2);
  });
});

describe("AC2: configurable at runtime, defaults unchanged", () => {
  test("env var is re-read per request: tightening and relaxing apply without a restart", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    vi.stubEnv(SELFHOST_LLM_DAILY_QUOTA_ENV, "2");
    stubDockerAnonymousSession();
    const calls = { classify: 0, country: 0 };
    const gateway = makeGateway(calls);

    expect((await gateway(anonymousCountryBrief(), { waitUntil: () => {} })).status).toBe(200);
    expect((await gateway(anonymousCountryBrief(), { waitUntil: () => {} })).status).toBe(200);

    // Operator tightens the cap mid-flight: the already-spent count (2) is
    // over the new cap of 1, so the very next request is rejected.
    vi.stubEnv(SELFHOST_LLM_DAILY_QUOTA_ENV, "1");
    expect((await gateway(anonymousCountryBrief(), { waitUntil: () => {} })).status).toBe(429);

    // Operator removes the override: the built-in floor governs again and
    // the same caller is let back in (2 spent < 50/day floor).
    vi.stubEnv(SELFHOST_LLM_DAILY_QUOTA_ENV, "");
    expect((await gateway(anonymousCountryBrief(), { waitUntil: () => {} })).status).toBe(200);
    expect(calls.country).toBe(3);
  });

  test("unset env keeps the built-in 50/day anonymous floor: requests 1-50 pass, 51st is 429", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    // Explicitly no SELFHOST_LLM_DAILY_QUOTA — default behavior must be untouched.
    stubDockerAnonymousSession();
    const calls = { classify: 0, country: 0 };
    const gateway = makeGateway(calls);

    let lastStatus = 0;
    for (let i = 0; i < DIRECT_LLM_UNVERIFIED_DAILY_QUOTA_LIMIT; i += 1) {
      lastStatus = (await gateway(anonymousCountryBrief(), { waitUntil: () => {} })).status;
    }
    expect(lastStatus).toBe(200);
    expect(calls.country).toBe(DIRECT_LLM_UNVERIFIED_DAILY_QUOTA_LIMIT);

    const over = await gateway(anonymousCountryBrief(), { waitUntil: () => {} });
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({
      error: "Direct LLM daily quota exceeded",
      limit: DIRECT_LLM_UNVERIFIED_DAILY_QUOTA_LIMIT,
    });
    expect(calls.country).toBe(DIRECT_LLM_UNVERIFIED_DAILY_QUOTA_LIMIT);
  });

  test("hosted (non-docker) ignores SELFHOST_LLM_DAILY_QUOTA entirely, even when set to 0", async () => {
    // No LOCAL_API_MODE — a hosted deployment. If the self-host variable
    // leaked into hosted enforcement, `0` would deny this operator key.
    vi.stubEnv(SELFHOST_LLM_DAILY_QUOTA_ENV, "0");
    resolveClerkSession.mockResolvedValue(null);
    validateApiKey.mockResolvedValue({
      valid: true,
      required: true,
      kind: "enterprise",
      credential: "operator-test-key",
    });
    const calls = { classify: 0, country: 0 };
    const gateway = makeGateway(calls);
    const classify = () =>
      gateway(
        req(`${CLASSIFY_PATH}?title=Novel%20headline`, {
          headers: { "X-WorldMonitor-Key": "operator-test-key" },
        }),
        { waitUntil: () => {} },
      );

    expect((await classify()).status).toBe(200);
    expect((await classify()).status).toBe(200);
    expect(calls.classify).toBe(2);
  });
});
