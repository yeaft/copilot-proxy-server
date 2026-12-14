export const CREDITS_PER_USD = 100;

export interface CostRates {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

// Copilot model picker rates supplied by the operator, in credits per million tokens.
// A zero cache-write rate is intentional; a model not in this table has no known rate.
const MODEL_RATES = new Map<string, CostRates>();
for (const [model, input, output, cache_read, cache_write] of [
  ["gemini-3.8-flash", 75, 375, 7.5, 0],
  ["gemini-4-argon", 400, 2_000, 20, 0],
  ["gemini-4-carbon", 400, 2_000, 20, 0],
  ["gemini-4-hydrogen", 150, 750, 7.5, 0],
  ["gemini-4-neon", 300, 1_500, 15, 0],
  ["gpt-5.3-codex", 175, 1_400, 17.5, 0],
  ["gpt-5.6-luna", 20, 120, 2, 25],
  ["gpt-5.6-sol", 400, 2_000, 40, 500],
  ["gpt-5.6-sol-fast", 800, 4_000, 80, 1_000],
  ["gpt-6-astra", 1_000, 5_000, 100, 1_250],
  ["gpt-6-luna", 10, 50, 1, 12.5],
  ["gpt-6-sol", 200, 1_000, 20, 250],
  ["gpt-6.1-sol", 200, 1_000, 10, 250],
  ["gpt-6.1-terra", 100, 500, 5, 125],
  ["gpt-6.2-astra", 800, 4_000, 40, 1_000],
  ["gpt-6.2-sol", 200, 1_000, 10, 250],
  ["gpt-6.3-astra", 800, 4_000, 40, 1_000],
  ["grok-4.6", 200, 600, 50, 0],
  ["grok-4.7", 200, 600, 50, 0],
  ["mai-code-2", 100, 500, 5, 0],
  ["mai-code-2-flash", 10, 50, 1, 0],
  ["mai-code-1.1-flash", 20, 120, 2, 25],
] as const) {
  MODEL_RATES.set(model, { input, output, cache_read, cache_write });
}

export function modelCostRates(model: string): CostRates | null {
  // Allow the display names in the picker, but don't guess a rate for another variant.
  const key = model.trim().toLowerCase().replace(/\s+/g, "-");
  return MODEL_RATES.get(key === "gpt-5.6-sol-fast-(internal-only)" ? "gpt-5.6-sol-fast" : key) ?? null;
}

export interface CostUsage {
  input: number | null;
  output: number | null;
  input_cache_read: number | null;
  input_cache_write: number | null;
}

/** Older rows cannot distinguish four stored zeros from missing usage. */
export function isZeroUsagePlaceholder(usage: CostUsage): boolean {
  const { input, output, input_cache_read, input_cache_write } = usage;
  return input === 0 && output === 0 && input_cache_read === 0 && input_cache_write === 0;
}

type Components<T> = { uncached_input: T; output: T; cache_read: T; cache_write: T };
const COST_KEYS = ["uncached_input", "output", "cache_read", "cache_write"] as const;
const emptyComponents = (): Components<bigint> => ({ uncached_input: 0n, output: 0n, cache_read: 0n, cache_write: 0n });
// One unit is 0.5 microcredit (5 nano-USD). All configured rates are multiples
// of half a credit per million tokens; use integer arithmetic until serialization.
const UNITS_PER_CREDIT = 2_000_000;
const UNITS_PER_USD = UNITS_PER_CREDIT * CREDITS_PER_USD;
const charge = (tokens: bigint, rate: number) => tokens * BigInt(rate * 2);

type Exclusion = "missing_usage_requests" | "unpriced_requests" | "invalid_usage_requests";
type RequestCost = { units: Components<bigint>; tokens: Components<bigint> } | Exclusion;

export function estimateRequestCost(rates: CostRates | null, usage: CostUsage): RequestCost {
  return priceTokens(rates, usage, charge);
}

export function priceTokens(
  rates: CostRates | null,
  usage: CostUsage,
  chargeAtRate: (tokens: bigint, rate: number) => bigint,
  cacheWriteIsMiss = false,
): RequestCost {
  const { input, output, input_cache_read: read, input_cache_write: write } = usage;
  if (input === null || output === null || read === null || write === null) return "missing_usage_requests";
  if (isZeroUsagePlaceholder(usage)) return "missing_usage_requests";
  if (!rates) return "unpriced_requests";
  if (![input, output, read, write].every((tokens) => Number.isSafeInteger(tokens) && tokens >= 0)
      || read > input || write > input - read) return "invalid_usage_requests";

  // Both cache categories are already included in input; reasoning is already included in output.
  const tokens = {
    uncached_input: BigInt(input - read - (cacheWriteIsMiss ? 0 : write)),
    output: BigInt(output),
    cache_read: BigInt(read),
    cache_write: BigInt(cacheWriteIsMiss ? 0 : write),
  };
  return {
    tokens,
    units: {
      uncached_input: chargeAtRate(tokens.uncached_input, rates.input),
      output: chargeAtRate(tokens.output, rates.output),
      cache_read: chargeAtRate(tokens.cache_read, rates.cache_read),
      cache_write: chargeAtRate(tokens.cache_write, rates.cache_write),
    },
  };
}

interface CostCoverage extends Record<Exclusion | "priced_requests", number> {
  /** Only tokens included in the estimate; cached input is not counted twice. */
  tokens: Components<number> | null;
}

export interface CostSummary extends CostCoverage {
  credits: number | null;
  usd: number | null;
  components_usd: Components<number> | null;
}

export class TokenCostAccumulator {
  private components = emptyComponents();
  private tokens = emptyComponents();
  private counts = { priced_requests: 0, missing_usage_requests: 0, unpriced_requests: 0, invalid_usage_requests: 0 };

  add(cost: RequestCost | null): void {
    if (cost === null) return; // Not a successful generation.
    if (typeof cost === "string") {
      this.counts[cost]++;
      return;
    }
    this.counts.priced_requests++;
    for (const key of COST_KEYS) {
      this.components[key] += cost.units[key];
      this.tokens[key] += cost.tokens[key];
    }
  }

  totals(unitsPerAmount: number): CostCoverage & { units: number | null; amount: number | null; components: Components<number> | null } {
    if (!this.counts.priced_requests) return { ...this.counts, units: null, amount: null, components: null, tokens: null };
    const { uncached_input, output, cache_read, cache_write } = this.components;
    const units = Number(uncached_input + output + cache_read + cache_write);
    return {
      ...this.counts,
      units,
      amount: units / unitsPerAmount,
      components: {
        uncached_input: Number(uncached_input) / unitsPerAmount,
        output: Number(output) / unitsPerAmount,
        cache_read: Number(cache_read) / unitsPerAmount,
        cache_write: Number(cache_write) / unitsPerAmount,
      },
      tokens: {
        uncached_input: Number(this.tokens.uncached_input),
        output: Number(this.tokens.output),
        cache_read: Number(this.tokens.cache_read),
        cache_write: Number(this.tokens.cache_write),
      },
    };
  }
}

export class CostAccumulator extends TokenCostAccumulator {
  finish(): CostSummary {
    const { units, amount, components, ...coverage } = this.totals(UNITS_PER_USD);
    return { ...coverage, credits: units === null ? null : units / UNITS_PER_CREDIT, usd: amount, components_usd: components };
  }
}
