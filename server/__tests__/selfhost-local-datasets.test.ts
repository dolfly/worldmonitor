// @vitest-environment node
//
// DO-686 (R11) — premium datasets locally recreated in self-host mode.
//
// The Pro Intelligence Suite datasets are seeder-backed: their data already
// lives in the install's own Redis, computed from free/public upstream
// sources. The one gap was the server gate: these RPC paths sat in
// PREMIUM_RPC_PATHS / ENDPOINT_ENTITLEMENTS, so a docker browser without a
// desktop key was refused before the handler could read that local data.
//
// This suite pins two things:
//   1. Registry invariants — every self-host local dataset path is a premium
//      path (the allowlist can only ever *narrow* the gate, never widen it),
//      and the paid-upstream / API-only lookups stay OUT of the allowlist.
//   2. Gateway behavior — with LOCAL_API_MODE=docker + SELFHOST_UNLOCK_ALL=1,
//      the seeder-backed paths reach the handler; the paid-upstream and
//      legacy-premium surfaces stay gated; without the switch, and on hosted,
//      nothing changes.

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

const resolveClerkSession = vi.fn().mockResolvedValue(null);
vi.mock("../_shared/auth-session", () => ({
  resolveClerkSession: (...a: unknown[]) => resolveClerkSession(...a),
}));

// Model the real api/_api-key.js split: forceKey rejects the anonymous wms_
// session, a non-forceKey request carries the session through as valid.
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

vi.mock("../_shared/redis", async (importOriginal) => ({
  ...await importOriginal<typeof import("../_shared/redis")>(),
  cachedFetchJson: vi.fn().mockImplementation(async (_k: string, _t: number, f: () => unknown) => f()),
  runRedisPipeline: vi.fn().mockResolvedValue([]),
}));

import { createDomainGateway } from "../gateway";
import { SELFHOST_LOCAL_DATASET_PATHS, isSelfHostLocalDatasetPath } from "../_shared/selfhost-local-datasets";
import { PREMIUM_RPC_PATHS } from "../../src/shared/premium-paths";
import { TIER_GATED_PATHS } from "../_shared/entitlement-check";

// One tier-gated seeder-backed path, one premium-only (non-tier) seeder-backed
// path, and one paid-upstream premium path that must stay relay-gated.
const FOOD_STOCKS_PATH = "/api/resilience/v1/get-food-stocks";
const RESILIENCE_SCORE_PATH = "/api/resilience/v1/get-resilience-score";
const PAID_AVIATION_PATH = "/api/aviation/v1/list-airport-flights";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeGateway(calls: Record<string, number>) {
  return createDomainGateway([
    {
      method: "GET",
      path: FOOD_STOCKS_PATH,
      handler: async () => {
        calls.foodStocks += 1;
        return json({ ok: true, route: "food-stocks" });
      },
    },
    {
      method: "GET",
      path: RESILIENCE_SCORE_PATH,
      handler: async () => {
        calls.resilienceScore += 1;
        return json({ ok: true, route: "resilience-score" });
      },
    },
    {
      method: "GET",
      path: PAID_AVIATION_PATH,
      handler: async () => {
        calls.paidAviation += 1;
        return json({ ok: true, route: "paid-aviation" });
      },
    },
  ]);
}

function req(path: string) {
  return new Request(`https://www.worldmonitor.app${path}`, { method: "GET" });
}

function stubDockerAnonymousSession() {
  resolveClerkSession.mockResolvedValue(null);
  validateApiKey.mockImplementation(async (_request: Request, options?: { forceKey?: boolean }) =>
    options?.forceKey === true
      ? { valid: false, required: true, error: "Pro authentication required" }
      : { valid: true, required: false, kind: "session" });
}

beforeEach(() => {
  checkEndpointRateLimit.mockReset().mockResolvedValue(null);
  checkRateLimit.mockReset().mockResolvedValue(null);
  checkEntitlementDetailed.mockReset().mockResolvedValue({ response: null, entitlements: null });
  getEntitlements.mockReset().mockResolvedValue(null);
  resolveClerkSession.mockReset().mockResolvedValue(null);
  validateApiKey.mockReset().mockResolvedValue({ valid: false, required: true, error: "API key required" });
  deliverUsageEvents.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("registry invariants", () => {
  test("every self-host local dataset path is premium-gated (allowlist only narrows)", () => {
    const missing = [...SELFHOST_LOCAL_DATASET_PATHS].filter((p) => !PREMIUM_RPC_PATHS.has(p));
    expect(missing).toEqual([]);
  });

  test("the seeder-backed Pro Intelligence paths are exactly the documented set", () => {
    expect([...SELFHOST_LOCAL_DATASET_PATHS].sort()).toEqual([
      "/api/market/v1/get-physical-divergence-index",
      "/api/market/v1/get-physical-premiums",
      "/api/military/v1/get-defense-industrial-base",
      "/api/resilience/v1/get-demographics-capability",
      "/api/resilience/v1/get-food-stocks",
      "/api/resilience/v1/get-resilience-indicators",
      "/api/resilience/v1/get-resilience-ranking",
      "/api/resilience/v1/get-resilience-score",
      "/api/supply-chain/v1/get-chokepoint-dependencies",
      "/api/supply-chain/v1/get-country-vulnerabilities",
      "/api/supply-chain/v1/get-mineral-production",
      "/api/supply-chain/v1/list-vulnerability-rankings",
    ]);
  });

  test("paid-upstream and LLM-backed premium lookups stay out of the local allowlist", () => {
    const mustStayGated = [
      "/api/aviation/v1/list-airport-flights",
      "/api/aviation/v1/get-carrier-ops",
      "/api/aviation/v1/get-flight-status",
      "/api/aviation/v1/search-flight-prices",
      "/api/military/v1/get-aircraft-details",
      "/api/intelligence/v1/classify-event",
      "/api/chat-analyst",
    ];
    for (const path of mustStayGated) {
      expect(isSelfHostLocalDatasetPath(path)).toBe(false);
    }
  });

  test("tier-gated local dataset paths are a subset of the tier gate", () => {
    // Every allowlist entry is premium-gated; the tier-gated ones must also be
    // tier-gated so the gateway bypass below covers both enforcement layers.
    for (const path of SELFHOST_LOCAL_DATASET_PATHS) {
      if (TIER_GATED_PATHS.has(path)) continue;
      // The two resilience summary routes are legacy-premium (not tier-gated).
      expect(path).toMatch(/^\/api\/resilience\/v1\/get-resilience-(score|ranking)$/);
    }
  });
});

describe("gateway — self-host local dataset recreation", () => {
  test("docker + SELFHOST_UNLOCK_ALL=1 serves the seeder-backed dataset paths locally", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    vi.stubEnv("SELFHOST_UNLOCK_ALL", "1");
    stubDockerAnonymousSession();
    const calls = { foodStocks: 0, resilienceScore: 0, paidAviation: 0 };
    const gateway = makeGateway(calls);

    const food = await gateway(req(`${FOOD_STOCKS_PATH}?country_code=US`), { waitUntil: () => {} });
    const score = await gateway(req(`${RESILIENCE_SCORE_PATH}?countryCode=US`), { waitUntil: () => {} });

    expect(food.status).toBe(200);
    expect(score.status).toBe(200);
    expect(calls.foodStocks).toBe(1);
    expect(calls.resilienceScore).toBe(1);
    expect(checkEntitlementDetailed).not.toHaveBeenCalled();
  });

  test("docker + SELFHOST_UNLOCK_ALL=1 keeps the paid-upstream premium lookups gated", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    vi.stubEnv("SELFHOST_UNLOCK_ALL", "1");
    stubDockerAnonymousSession();
    const calls = { foodStocks: 0, resilienceScore: 0, paidAviation: 0 };
    const gateway = makeGateway(calls);

    const paid = await gateway(req(PAID_AVIATION_PATH), { waitUntil: () => {} });

    expect(paid.status).toBe(401);
    expect(calls.paidAviation).toBe(0);
  });

  test("docker WITHOUT the switch keeps the seeder-backed dataset paths gated", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    stubDockerAnonymousSession();
    const calls = { foodStocks: 0, resilienceScore: 0, paidAviation: 0 };
    const gateway = makeGateway(calls);

    const food = await gateway(req(`${FOOD_STOCKS_PATH}?country_code=US`), { waitUntil: () => {} });

    expect(food.status).toBe(401);
    expect(calls.foodStocks).toBe(0);
  });

  test("hosted ignores the switch entirely (SELFHOST_UNLOCK_ALL is docker-only)", async () => {
    vi.stubEnv("SELFHOST_UNLOCK_ALL", "1");
    stubDockerAnonymousSession();
    const calls = { foodStocks: 0, resilienceScore: 0, paidAviation: 0 };
    const gateway = makeGateway(calls);

    const food = await gateway(req(`${FOOD_STOCKS_PATH}?country_code=US`), { waitUntil: () => {} });

    expect(food.status).toBe(401);
    expect(calls.foodStocks).toBe(0);
  });
});
