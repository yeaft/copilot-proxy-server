import assert from "node:assert/strict";
import test from "node:test";

import { DeepSeekCostAccumulator, deepSeekCostRates, deepSeekPeriod, estimateDeepSeekCost } from "../src/lib/deepseek-pricing.js";

const million = 1_000_000;
const usage = { input: 2 * million, output: million, input_cache_read: million, input_cache_write: million };
const offPeak = Date.parse("2026-12-14T00:00:00Z");
const peak = Date.parse("2026-12-14T01:00:00Z");

test("DeepSeek charges CNY for misses (including writes), hits and output, at both tariffs", () => {
  for (const [name, miss, hit, output, offTotal] of [
    ["deepseek-flash", 1, 0.02, 4, 5.02],
    ["DeepSeek-V4-Flash", 1, 0.02, 4, 5.02],
    ["deepseek-v4-flash-vision-exp", 1, 0.02, 4, 5.02],
    ["deepseek-v4-pro", 4.5, 0.15, 13.5, 18.15],
  ] as const) {
    for (const [time, multiplier] of [[offPeak, 1], [peak, 2]]) {
      const costs = new DeepSeekCostAccumulator();
      costs.add(estimateDeepSeekCost(deepSeekCostRates(name), usage, time));
      const totals = costs.finish();
      assert.deepEqual(totals.tokens, { uncached_input: million, cache_read: million, output: million, cache_write: 0 });
      assert.deepEqual(totals.components_cny, { uncached_input: miss * multiplier, cache_read: hit * multiplier, output: output * multiplier, cache_write: 0 });
      assert.equal(totals.cny, offTotal * multiplier);
    }
  }
});

test("Beijing peak boundaries, weekends including makeup days, and both years' holidays", () => {
  for (const [utc, period] of [
    ["2026-12-14T00:59:59.999Z", "off_peak"],
    ["2026-12-14T01:00:00Z", "peak"],
    ["2026-12-14T03:59:59.999Z", "peak"],
    ["2026-12-14T04:00:00Z", "off_peak"],
    ["2026-12-14T05:59:59.999Z", "off_peak"],
    ["2026-12-14T06:00:00Z", "peak"],
    ["2026-12-14T09:59:59.999Z", "peak"],
    ["2026-12-14T10:00:00Z", "off_peak"],
    ["2026-12-13T18:00:00Z", "off_peak"], // Monday before peak in Beijing.
    ["2026-09-20T02:00:00Z", "off_peak"], // Makeup Sunday stays off-peak.
    ["2026-10-07T02:00:00Z", "off_peak"],
    ["2026-10-08T02:00:00Z", "peak"],
    ["2027-02-12T02:00:00Z", "off_peak"],
    ["2027-02-15T02:00:00Z", "peak"],
    ["2028-01-03T02:00:00Z", null], // Monday, potentially a holiday; no guessing.
    ["2028-01-02T02:00:00Z", "off_peak"], // Sunday, definitely off-peak.
  ] as const) assert.equal(deepSeekPeriod(Date.parse(utc)), period, utc);
});

test("DeepSeek distinguishes unknown tariffs, unknown models, missing/invalid usage and tiny charges", () => {
  const flash = deepSeekCostRates("deepseek-flash");
  const costs = new DeepSeekCostAccumulator();
  costs.add(estimateDeepSeekCost(flash, usage, Date.parse("2028-01-03T02:00:00Z")));
  costs.add(estimateDeepSeekCost(deepSeekCostRates("deepseek-chat"), usage, peak));
  costs.add(estimateDeepSeekCost(flash, { ...usage, output: null }, peak));
  costs.add(estimateDeepSeekCost(flash, { ...usage, input_cache_read: 2 * million }, peak));
  assert.deepEqual(costs.finish(), {
    cny: null, components_cny: null, tokens: null, priced_requests: 0, missing_usage_requests: 1,
    unpriced_requests: 1, invalid_usage_requests: 1, unknown_period_requests: 1,
  });
  const tiny = estimateDeepSeekCost(flash, { input: 1, output: 0, input_cache_read: 1, input_cache_write: 0 }, offPeak);
  for (let i = 0; i < 5_000; i++) costs.add(tiny);
  assert.equal(costs.finish().cny, 0.0001);
});
