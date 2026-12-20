/**
 * Per-key quota configuration for operator keys (`WORLDMONITOR_VALID_KEYS`).
 *
 * Operator keys carry no Convex entitlement row, so the gateway and the MCP
 * edge meter them against hardcoded circuit-breaker ceilings
 * (`OPERATOR_KEY_DAILY_CEILINGS`) rather than a sold plan allowance. A
 * self-hosted (`LOCAL_API_MODE=docker`) install has neither backend, but an
 * operator with several keys still wants per-key spend control: one leaked key
 * must not drain the whole REST or MCP budget.
 *
 * `WORLDMONITOR_KEY_QUOTAS` pins limits for individual keys in one JSON object:
 *
 *   WORLDMONITOR_KEY_QUOTAS={"key-a":{"rpm":60,"day":1000,"mcpDay":500},"key-b":{"rpm":300,"day":10000}}
 *
 * Each entry's fields are optional and honoured independently:
 *
 *   - `rpm`    per-minute REST burst (server/gateway.ts). Default:
 *              ENTERPRISE_API_RATE_LIMIT.
 *   - `day`    REST requests per UTC day (server/gateway.ts). Default:
 *              OPERATOR_KEY_DAILY_CEILINGS.restRequests.
 *   - `mcpDay` MCP tool calls per UTC day (api/mcp/dispatch.ts). Default:
 *              OPERATOR_KEY_DAILY_CEILINGS.mcpUnits.
 *
 * A key whose quota carries an `rpm`/`day` field enforces its REST limits even
 * while `API_RATE_LIMIT_ENFORCE` is off — the operator asked for the limit, and
 * shadow mode would defeat it. Fields are honoured independently: a key listed
 * with only `mcpDay` changes just the MCP ceiling and leaves its REST traffic
 * on the legacy shadow behaviour. A key that is NOT configured keeps today's
 * behaviour exactly (the legacy ceilings, enforced only under the flag).
 */

export const OPERATOR_KEY_QUOTAS_ENV = 'WORLDMONITOR_KEY_QUOTAS';

export interface OperatorKeyQuota {
  /** Per-minute REST burst (requests / minute). */
  rpm?: number;
  /** REST requests per UTC day. */
  day?: number;
  /** MCP tool calls per UTC day. */
  mcpDay?: number;
}

const QUOTA_FIELDS = ['rpm', 'day', 'mcpDay'] as const;

/**
 * A usable quota field: a finite positive integer. `0` is deliberately
 * rejected — `slidingWindow(0)` rejects every request and `reserveDailyMeter`
 * treats `allowance <= 0` as "no limit", so a literal 0 would either hard-block
 * or silently un-limit depending on the surface. Non-integers, negatives, NaN
 * and Infinity also fall back to the caller's default.
 */
function parseQuotaField(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return undefined;
  return parsed;
}

/**
 * Parse a raw `WORLDMONITOR_KEY_QUOTAS` value into `key → quota`.
 *
 * Returns `null` when the value is unset, blank, not a JSON object, or
 * unparseable. Individual malformed entries (a non-object entry, a key with no
 * usable field) are dropped rather than making the whole config fatal. Exported
 * for direct unit testing.
 */
export function parseOperatorKeyQuotas(
  raw: string | undefined,
): Map<string, OperatorKeyQuota> | null {
  if (raw === undefined || raw.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const quotas = new Map<string, OperatorKeyQuota>();
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (key.trim() === '') continue;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const fields = entry as Record<string, unknown>;
    const quota: OperatorKeyQuota = {};
    for (const field of QUOTA_FIELDS) {
      const value = parseQuotaField(fields[field]);
      if (value !== undefined) quota[field] = value;
    }
    if (quota.rpm === undefined && quota.day === undefined && quota.mcpDay === undefined) continue;
    quotas.set(key, quota);
  }
  return quotas;
}

// Memoize the parse on the raw env string so the hot request path skips
// JSON.parse, while a changed `process.env` value (or a `vi.stubEnv` in tests)
// re-parses on the next call.
let cachedRaw: string | undefined;
let cachedParsed: Map<string, OperatorKeyQuota> | null | undefined;

function operatorKeyQuotas(): Map<string, OperatorKeyQuota> | null {
  const raw = process.env[OPERATOR_KEY_QUOTAS_ENV];
  if (raw === cachedRaw) return cachedParsed ?? null;
  cachedRaw = raw;
  cachedParsed = parseOperatorKeyQuotas(raw);
  return cachedParsed ?? null;
}

/**
 * The configured quota for one operator key, or `undefined` when the key is not
 * configured (or the env var is absent / malformed). Read at call time so a
 * compose env change takes effect on the next request without an image rebuild.
 */
export function resolveOperatorKeyQuota(key: string): OperatorKeyQuota | undefined {
  return operatorKeyQuotas()?.get(key);
}
