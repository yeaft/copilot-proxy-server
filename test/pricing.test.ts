import assert from "node:assert/strict";
import test from "node:test";

import { CostAccumulator, estimateRequestCost, modelCostRates } from "../src/lib/pricing.js";

const usage = {
  input: 1_000_000,
  output: 100_000,
  input_cache_read: 600_000,
  input_cache_write: 200_000,
};

function estimate(model: string, tokens = usage) {
  const costs = new CostAccumulator();
  costs.add(estimateRequestCost(modelCostRates(model), tokens));
  return costs.finish();
}

// Snapshot the operator-supplied rates independently of the lookup implementation.
const pickerRates = [
  ["Gemini 3.8 Flash", 75, 375, 7.5, 0],
  ["Gemini 4 Argon", 400, 2_000, 20, 0],
  ["Gemini 4 Carbon", 400, 2_000, 20, 0],
  ["Gemini 4 Hydrogen", 150, 750, 7.5, 0],
  ["Gemini 4 Neon", 300, 1_500, 15, 0],
  ["GPT-5.3-Codex", 175, 1_400, 17.5, 0],
  ["GPT-5.6 Luna", 20, 120, 2, 25],
  ["GPT-5.6 Sol", 400, 2_000, 40, 500],
  ["GPT-5.6 Sol Fast (Internal only)", 800, 4_000, 80, 1_000],
  ["GPT-6 Astra", 1_000, 5_000, 100, 1_250],
  ["GPT-6 Luna", 10, 50, 1, 12.5],
  ["GPT-6 Sol", 200, 1_000, 20, 250],
  ["GPT-6.1 Sol", 200, 1_000, 10, 250],
  ["GPT-6.1 Terra", 100, 500, 5, 125],
  ["GPT-6.2 Astra", 800, 4_000, 40, 1_000],
  ["GPT-6.2 Sol", 200, 1_000, 10, 250],
  ["GPT-6.3 Astra", 800, 4_000, 40, 1_000],
  ["Grok 4.6", 200, 600, 50, 0],
  ["Grok 4.7", 200, 600, 50, 0],
  ["MAI Code 2", 100, 500, 5, 0],
  ["MAI Code 2 Flash", 10, 50, 1, 0],
  ["MAI-Code-1.1-Flash", 20, 120, 2, 25],
] as const;

for (const [display, input, output, cache_read, cache_write] of pickerRates) {
  test(`${display} uses the picker rates for all four token categories`, () => {
    const rates = { input, output, cache_read, cache_write };
    assert.deepEqual(modelCostRates(display), rates);
    const model = display.replace(/ \(Internal only\)$/, "").toLowerCase().replaceAll(" ", "-");
    assert.deepEqual(modelCostRates(model), rates);
    const million = 1_000_000;
    assert.deepEqual(estimate(model, {
      input: 3 * million, output: million, input_cache_read: million, input_cache_write: million,
    }).components_usd, {
      uncached_input: input / 100, output: output / 100, cache_read: cache_read / 100, cache_write: cache_write / 100,
    });
  });
}

test("charges each token once, with a separate write rate including when it is zero", () => {
  assert.deepEqual(estimate("gpt-6.2-sol"), {
    credits: 196, usd: 1.96, components_usd: { uncached_input: 0.4, output: 1, cache_read: 0.06, cache_write: 0.5 },
    tokens: { uncached_input: 200_000, output: 100_000, cache_read: 600_000, cache_write: 200_000 },
    priced_requests: 1, missing_usage_requests: 0, unpriced_requests: 0, invalid_usage_requests: 0,
  });
  assert.deepEqual(estimate("gemini-4-neon").components_usd, {
    uncached_input: 0.6, output: 1.5, cache_read: 0.09, cache_write: 0,
  });
  // 12.5 credits per million keeps fractional rates and tiny charges without rounding per request.
  const tiny = { input: 1, output: 0, input_cache_read: 0, input_cache_write: 1 };
  assert.equal(estimate("gpt-6-luna", tiny).usd, 0.000000125);
  const costs = new CostAccumulator();
  for (let i = 0; i < 80_000; i++) costs.add(estimateRequestCost(modelCostRates("gpt-6-luna"), tiny));
  assert.equal(costs.finish().usd, 0.01);
});

test("unknown rate, missing usage, and invalid splits are distinct from a legitimate zero", () => {
  const rates = modelCostRates("gpt-6.2-sol");
  for (const model of ["gpt-6.2-sol-fast", "gpt-6-luna-decisions", "deepseek-flash", "__proto__", "gpt-5.5", "MAI-Experimental (Internal) (Preview)"]) {
    const result = estimate(model);
    assert.equal(result.usd, null);
    assert.equal(result.unpriced_requests, 1);
  }
  assert.equal(estimateRequestCost(rates, { ...usage, input_cache_write: null }), "missing_usage_requests");
  for (const bad of [
    { input: -1 }, { input: 500_000 }, { input_cache_write: 400_001 }, { input_cache_read: -1 },
    { output: 1.5 }, { output: Number.POSITIVE_INFINITY }, { output: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const result = estimate("gpt-6.2-sol", { ...usage, ...bad });
    assert.equal(result.usd, null);
    assert.equal(result.invalid_usage_requests, 1);
  }
  assert.equal(estimate("gpt-6.2-sol", { input: 0, output: 0, input_cache_read: 0, input_cache_write: 0 }).missing_usage_requests, 1);
  assert.equal(estimate("gemini-4-neon", { input: 50, output: 0, input_cache_read: 0, input_cache_write: 50 }).usd, 0);
});
