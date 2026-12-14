import { priceTokens, TokenCostAccumulator, type CostRates, type CostUsage } from "./pricing.js";

// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// CNY per million tokens. The Flash aliases all use the same rate card.
type Period = "off_peak" | "peak";
export type DeepSeekRates = Record<Period, CostRates>;
export const DEEPSEEK_RATE_CARD = {
  "deepseek-flash": {
    off_peak: { input: 1, output: 4, cache_read: 0.02, cache_write: 0 },
    peak: { input: 2, output: 8, cache_read: 0.04, cache_write: 0 },
  },
  "deepseek-v4-pro": {
    off_peak: { input: 4.5, output: 13.5, cache_read: 0.15, cache_write: 0 },
    peak: { input: 9, output: 27, cache_read: 0.3, cache_write: 0 },
  },
} satisfies Record<string, DeepSeekRates>;
const rates = new Map<string, DeepSeekRates>([
  ...Object.entries(DEEPSEEK_RATE_CARD).map(([key, value]): [string, DeepSeekRates] => [key, value]),
  ["deepseek-v4-flash", DEEPSEEK_RATE_CARD["deepseek-flash"]],
  ["deepseek-v4-flash-vision-exp", DEEPSEEK_RATE_CARD["deepseek-flash"]],
]);

export function deepSeekCostRates(model: string): DeepSeekRates | null {
  return rates.get(model.trim().toLowerCase()) ?? null;
}

// State Council days-off periods; makeup Saturdays and Sundays remain off-peak
// because DeepSeek explicitly says all weekends are off-peak.
// https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm
// https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm
const holidays = new Map<number, Array<[number, number]>>([
  [2026, [[101, 103], [215, 223], [404, 406], [501, 505], [619, 621], [925, 927], [1001, 1007]]],
  [2027, [[101, 103], [205, 213], [403, 405], [501, 505], [609, 609], [915, 915], [1001, 1007]]],
]);

export function deepSeekPeriod(startMs: number): Period | null {
  // Beijing time is UTC+8 for the published schedule, regardless of the host TZ.
  const beijing = new Date(startMs + 8 * 3_600_000);
  if (!Number.isFinite(beijing.getTime())) return null;
  const day = beijing.getUTCDay();
  const hour = beijing.getUTCHours();
  if (day === 0 || day === 6 || !((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18))) return "off_peak";
  const daysOff = holidays.get(beijing.getUTCFullYear());
  if (!daysOff) return null; // Can't distinguish a weekday holiday from peak without a verified calendar.
  const date = (beijing.getUTCMonth() + 1) * 100 + beijing.getUTCDate();
  return daysOff.some(([from, to]) => date >= from && date <= to) ? "off_peak" : "peak";
}

const UNITS_PER_CNY = 100_000_000; // One hundredth of a yuan per million tokens.
const charge = (tokens: bigint, rate: number) => tokens * BigInt(Math.round(rate * 100));
type PeriodCost = ReturnType<typeof priceTokens> | "unknown_period_requests";

export function estimateDeepSeekCost(model: DeepSeekRates | null, usage: CostUsage, startMs: number): PeriodCost {
  const period = deepSeekPeriod(startMs);
  // Validate even when the schedule is unknown; no separate write fee, so any
  // cache-write tokens reported are charged once as cache misses.
  const priced = priceTokens(model && model[period ?? "off_peak"], usage, charge, true);
  return !period && typeof priced !== "string" ? "unknown_period_requests" : priced;
}

export class DeepSeekCostAccumulator {
  private costs = new TokenCostAccumulator();
  private unknownPeriod = 0;

  add(cost: PeriodCost): void {
    if (cost === "unknown_period_requests") this.unknownPeriod++;
    else this.costs.add(cost);
  }

  finish() {
    const { units: _, amount, components, ...coverage } = this.costs.totals(UNITS_PER_CNY);
    return { ...coverage, unknown_period_requests: this.unknownPeriod, cny: amount, components_cny: components };
  }
}
