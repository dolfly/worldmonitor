// @vitest-environment node

import { afterEach, describe, expect, test } from "vitest";

import {
  OPERATOR_KEY_QUOTAS_ENV,
  parseOperatorKeyQuotas,
  resolveOperatorKeyQuota,
} from "../_shared/operator-key-quota";

const ORIGINAL_ENV = { ...process.env };

function setEnv(raw: string | undefined) {
  if (raw === undefined) delete process.env[OPERATOR_KEY_QUOTAS_ENV];
  else process.env[OPERATOR_KEY_QUOTAS_ENV] = raw;
}

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
});

describe("parseOperatorKeyQuotas", () => {
  test("returns null for unset or blank input", () => {
    expect(parseOperatorKeyQuotas(undefined)).toBeNull();
    expect(parseOperatorKeyQuotas("")).toBeNull();
    expect(parseOperatorKeyQuotas("   ")).toBeNull();
  });

  test("returns null for non-JSON, arrays and primitives", () => {
    expect(parseOperatorKeyQuotas("not-json")).toBeNull();
    expect(parseOperatorKeyQuotas("[]")).toBeNull();
    expect(parseOperatorKeyQuotas("42")).toBeNull();
    expect(parseOperatorKeyQuotas('"a key"')).toBeNull();
    expect(parseOperatorKeyQuotas("null")).toBeNull();
  });

  test("parses a full config with every field", () => {
    const quotas = parseOperatorKeyQuotas(
      '{"key-a":{"rpm":60,"day":1000,"mcpDay":500},"key-b":{"rpm":300,"day":10000}}',
    );
    expect(quotas).not.toBeNull();
    expect(quotas!.get("key-a")).toEqual({ rpm: 60, day: 1000, mcpDay: 500 });
    expect(quotas!.get("key-b")).toEqual({ rpm: 300, day: 10000 });
  });

  test("honours only the fields present on each entry", () => {
    const quotas = parseOperatorKeyQuotas('{"only-day":{"day":12},"only-rpm":{"rpm":7}}');
    expect(quotas!.get("only-day")).toEqual({ day: 12 });
    expect(quotas!.get("only-rpm")).toEqual({ rpm: 7 });
  });

  test("accepts numeric strings for every field", () => {
    const quotas = parseOperatorKeyQuotas('{"k":{"rpm":"60","day":"1000","mcpDay":"500"}}');
    expect(quotas!.get("k")).toEqual({ rpm: 60, day: 1000, mcpDay: 500 });
  });

  test("drops 0, negative, fractional, NaN and Infinity values", () => {
    const quotas = parseOperatorKeyQuotas(
      '{"zero":{"day":0},"neg":{"day":-5},"frac":{"day":1.5},"nan":{"day":"abc"}}',
    );
    // Every entry's only field is invalid, so every entry is dropped entirely.
    expect(quotas!.size).toBe(0);
  });

  test("drops malformed entries but keeps the valid ones", () => {
    const quotas = parseOperatorKeyQuotas(
      '{"good":{"day":100},"bad":"not-an-object","also-bad":{"day":0},"": {"day":5}}',
    );
    expect(quotas!.size).toBe(1);
    expect(quotas!.get("good")).toEqual({ day: 100 });
  });
});

describe("resolveOperatorKeyQuota", () => {
  test("is undefined for every key when the env var is unset", () => {
    setEnv(undefined);
    expect(resolveOperatorKeyQuota("key-a")).toBeUndefined();
  });

  test("resolves the configured quota for a listed key", () => {
    setEnv('{"key-a":{"rpm":60,"day":1000,"mcpDay":500}}');
    expect(resolveOperatorKeyQuota("key-a")).toEqual({ rpm: 60, day: 1000, mcpDay: 500 });
  });

  test("is undefined for a key absent from the config", () => {
    setEnv('{"key-a":{"rpm":60}}');
    expect(resolveOperatorKeyQuota("key-b")).toBeUndefined();
  });

  test("re-parses when the env value changes between calls", () => {
    setEnv('{"key-a":{"day":100}}');
    expect(resolveOperatorKeyQuota("key-a")).toEqual({ day: 100 });
    setEnv('{"key-a":{"day":200}}');
    expect(resolveOperatorKeyQuota("key-a")).toEqual({ day: 200 });
    setEnv(undefined);
    expect(resolveOperatorKeyQuota("key-a")).toBeUndefined();
  });

  test("is undefined when the config is malformed", () => {
    setEnv("not-json");
    expect(resolveOperatorKeyQuota("key-a")).toBeUndefined();
  });
});
