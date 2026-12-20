// @vitest-environment node
//
// TO independent verification for DO-683 (SELFHOST_LLM_DAILY_QUOTA) — the
// chat-analyst surface. api/chat-analyst.ts charges
// `premiumIdentity.directLlmDailyLimit` from resolvePremiumCallerIdentity on
// the SAME `llm:direct-usage:<userId>:<date>` counter the gateway uses, so
// the operator-key arm must resolve the same configured cap or one counter
// would be enforced against two different limits. The developer suites
// (premium-check-direct-llm-limit, premium-check-fallback-expiry) pin every
// other identity arm but never exercised the operator arm under docker mode.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const validateApiKey = vi.fn();
vi.mock("../../api/_api-key.js", () => ({
  validateApiKey: (...a: unknown[]) => validateApiKey(...a),
}));

vi.mock("../../api/_crypto.js", () => ({
  timingSafeIncludes: () => false,
}));

const validateBearerToken = vi.fn();
vi.mock("../auth-session", () => ({
  validateBearerToken: (...a: unknown[]) => validateBearerToken(...a),
}));

const getEntitlements = vi.fn();
vi.mock("../_shared/entitlement-check", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../_shared/entitlement-check")>();
  return {
    ...actual,
    getEntitlements: (...a: unknown[]) => getEntitlements(...a),
  };
});

const validateUserApiKey = vi.fn();
const validateUserApiKeyPrincipal = vi.fn();
vi.mock("../_shared/user-api-key", () => ({
  validateUserApiKey: (...a: unknown[]) => validateUserApiKey(...a),
  validateUserApiKeyPrincipal: (...a: unknown[]) => validateUserApiKeyPrincipal(...a),
}));

vi.mock("../_shared/mcp-internal-hmac", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../_shared/mcp-internal-hmac")>();
  return { ...actual, getInternalMcpVerifiedNonce: () => null };
});

import { resolvePremiumCallerIdentity } from "../_shared/premium-check";
import { SELFHOST_LLM_DAILY_QUOTA_ENV } from "../_shared/direct-llm-quota";
import { OPERATOR_KEY_DAILY_CEILINGS, operatorKeyQuotaPrincipal } from "../_shared/high-usage-alarm";

const OPERATOR_KEY = "operator-test-key";

function operatorKeyRequest() {
  return new Request("https://www.worldmonitor.app/api/chat-analyst", {
    method: "POST",
    headers: { "X-WorldMonitor-Key": OPERATOR_KEY },
  });
}

async function operatorArmLimit() {
  const identity = await resolvePremiumCallerIdentity(operatorKeyRequest());
  expect(identity.isPremium).toBe(true);
  if (!identity.isPremium) throw new Error("unreachable");
  expect(identity.kind).toBe("enterprise");
  // Same per-key principal the gateway and widget-agent charge, so all three
  // surfaces INCR one counter for this key.
  expect(identity.quotaUserId).toBe(await operatorKeyQuotaPrincipal(OPERATOR_KEY));
  return identity.directLlmDailyLimit;
}

beforeEach(() => {
  validateApiKey.mockReset().mockResolvedValue({
    valid: true,
    required: true,
    credential: OPERATOR_KEY,
  });
  validateBearerToken.mockReset();
  getEntitlements.mockReset().mockResolvedValue(null);
  validateUserApiKey.mockReset().mockResolvedValue(null);
  validateUserApiKeyPrincipal.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("self-host quota reaches the chat-analyst operator-key arm", () => {
  test("docker operator key resolves the configured daily cap", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    vi.stubEnv(SELFHOST_LLM_DAILY_QUOTA_ENV, "7");
    expect(await operatorArmLimit()).toBe(7);
  });

  test("docker operator key with quota 0 resolves 0 (deny-all is a real value, not a fallback)", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    vi.stubEnv(SELFHOST_LLM_DAILY_QUOTA_ENV, "0");
    expect(await operatorArmLimit()).toBe(0);
  });

  test("docker operator key keeps the built-in 5000/day ceiling when unset", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    expect(await operatorArmLimit()).toBe(OPERATOR_KEY_DAILY_CEILINGS.directLlmCalls);
  });

  test("docker operator key ignores malformed values and keeps the built-in ceiling", async () => {
    vi.stubEnv("LOCAL_API_MODE", "docker");
    for (const raw of ["abc", "-5", "1.5", "Infinity", "10,000", "  "]) {
      vi.stubEnv(SELFHOST_LLM_DAILY_QUOTA_ENV, raw);
      expect(await operatorArmLimit()).toBe(OPERATOR_KEY_DAILY_CEILINGS.directLlmCalls);
    }
  });

  test("hosted operator key ignores the self-host variable", async () => {
    // No LOCAL_API_MODE — hosted. The configured value must not leak in.
    vi.stubEnv(SELFHOST_LLM_DAILY_QUOTA_ENV, "7");
    expect(await operatorArmLimit()).toBe(OPERATOR_KEY_DAILY_CEILINGS.directLlmCalls);
  });
});
