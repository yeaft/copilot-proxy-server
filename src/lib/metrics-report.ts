/**
 * Dashboard analytics report, based on llm-proxy's `src/metrics.rs` report.
 * Provider cost estimates extend the shared shape. The caller supplies rows newest first.
 */
import { DEEPSEEK_RATE_CARD, DeepSeekCostAccumulator, deepSeekCostRates, estimateDeepSeekCost } from "./deepseek-pricing.js";
import { CREDITS_PER_USD, CostAccumulator, estimateRequestCost, isZeroUsagePlaceholder, modelCostRates, type CostSummary } from "./pricing.js";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const MAX_WINDOW_MS = 31 * DAY_MS;
const LATEST_VALID_MS = 8_640_000_000_000_000;
export const ROW_LIMIT = 100_000;
export const MODEL_LIMIT = 200;
const DEFAULT_BUCKETS = 48;
const MAX_BUCKETS = 240;
const MIN_STEP_MS = 1_000;
const BREAKDOWN_LIMIT = 50;
/** Per-model time series are reported for the busiest models only, to bound the payload. */
const MODEL_TREND_LIMIT = 8;
// Usage logs currently store only generation requests, under these labels.
const COPILOT_ENDPOINTS = new Set(["openai", "anthropic", "responses", "responses-ws", "gemini"]);
const DEEPSEEK_ENDPOINTS = new Set(["deepseek-chat-completions", "deepseek-messages", "deepseek-responses"]);
type CostProvider = "copilot" | "deepseek";

/** One stored request. Token fields are null when the upstream did not report usage. */
export interface MetricSample {
  ts: number;
  model: string;
  endpoint: string;
  status: number;
  outcome: string;
  duration_ms: number;
  /** Streamed requests only. */
  first_token_ms: number | null;
  input: number | null;
  output: number | null;
  input_cache_read: number | null;
  input_cache_write: number | null;
  /** Reasoning tokens counted in `output`; null for rows written before they were recorded. */
  reasoning: number | null;
}

export interface MetricsWindow {
  from: number;
  to: number;
  model?: string;
  step: number;
}

export class MetricsQueryError extends Error {}

function optionalInteger(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = /^-?\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw new MetricsQueryError("Use a valid UTC millisecond range of at most 31 days (from < to).");
  }
  return parsed;
}

/** Validate `from`/`to` (UTC ms), `model` and `step` (bucket width in ms). Defaults to the last 24 hours. */
export function resolveMetricsWindow(
  query: Partial<Record<"from" | "to" | "model" | "step", string>>,
  now: number
): MetricsWindow {
  const to = optionalInteger(query.to) ?? now;
  const from = optionalInteger(query.from) ?? to - DAY_MS;
  const span = to - from;
  if (from < 0 || span < 1 || span > MAX_WINDOW_MS || to > LATEST_VALID_MS) {
    throw new MetricsQueryError("Use a valid UTC millisecond range of at most 31 days (from < to).");
  }
  if (query.model !== undefined && query.model.length > 4096) {
    throw new MetricsQueryError("Model filter is too long.");
  }
  let step: number;
  const requested = query.step === undefined || query.step === "" ? undefined : Number(query.step);
  if (requested === undefined) {
    step = Math.floor((span - 1) / DEFAULT_BUCKETS) + 1;
  } else if (
    Number.isSafeInteger(requested) &&
    requested >= MIN_STEP_MS &&
    requested <= MAX_WINDOW_MS &&
    Math.floor((span - 1) / requested) < MAX_BUCKETS
  ) {
    step = requested;
  } else {
    throw new MetricsQueryError("Use a bucket step from 1 second to 31 days, with at most 240 buckets.");
  }
  return { from, to, model: query.model ? query.model : undefined, step };
}

/** `ok`, `http_<status>` for HTTP failures, or the proxy outcome (`cancelled`, `timeout`, ...). */
function resultLabel(status: number, outcome: string): string {
  const completed = outcome === "ok" || outcome === "success";
  if (completed && status >= 200 && status < 400) return "ok";
  if (completed || outcome === "http_error") return `http_${status}`;
  return outcome;
}

interface Share {
  name: string;
  requests: number;
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Largest groups first, capped at `BREAKDOWN_LIMIT` entries, so shares can sum to less than the total. */
function shares(counts: Map<string, number>): Array<Share> {
  return [...counts]
    .map(([name, requests]) => ({ name, requests }))
    .sort((a, b) => b.requests - a.requests || byName(a.name, b.name))
    .slice(0, BREAKDOWN_LIMIT);
}

interface TokenTotal {
  tokens: number | null;
  reported: number;
}

const TOKEN_KEYS = [
  "input",
  "output",
  "input_cache_read",
  "input_cache_write",
  "output_cache_read",
  "output_cache_write",
] as const;
type TokenKey = (typeof TOKEN_KEYS)[number];
type TokenTotals = Record<TokenKey, TokenTotal>;
type Usage = Record<TokenKey, number | null>;

function usageOf(sample: MetricSample): Usage {
  return {
    input: sample.input,
    output: sample.output,
    input_cache_read: sample.input_cache_read,
    input_cache_write: sample.input_cache_write,
    // Copilot does not report output caching.
    output_cache_read: null,
    output_cache_write: null,
  };
}

interface Percentiles {
  count: number;
  avg: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

/** Nearest-rank percentiles. */
function percentiles(values: Array<number>): Percentiles {
  values.sort((a, b) => a - b);
  const quantile = (p: number) => {
    const rank = Math.ceil((values.length * p) / 100);
    return rank > 0 ? values[rank - 1] : null;
  };
  return {
    count: values.length,
    avg: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
    p50: quantile(50),
    p95: quantile(95),
    p99: quantile(99),
  };
}

/**
 * Visible output generated after the first visible token: `(output - reasoning - 1)` tokens
 * over `duration - first token`. Only successful streamed requests with at least two visible
 * tokens qualify, so queueing, prompt processing, hidden reasoning and non-streamed responses
 * do not distort comparisons between models. (llm-proxy counts streamed reasoning deltas as
 * the first token instead; Copilot does not stream hidden reasoning, so it is excluded here.)
 */
function generation(
  error: boolean,
  duration: number,
  firstToken: number | null,
  output: number | null,
  reasoning: number | null
): [tokens: number, millis: number] | null {
  if (error || firstToken === null || output === null || reasoning === null) return null;
  const tokens = output - reasoning - 1;
  const millis = duration - firstToken;
  return tokens > 0 && millis > 0 ? [tokens, millis] : null;
}

interface Throughput {
  count: number;
  /** Median of per-request speeds. */
  p50: number | null;
  /** Token-weighted speed: all generated tokens over all generation time. */
  overall: number | null;
}

class ThroughputAccumulator {
  private rates: Array<number> = [];
  private tokens = 0;
  private millis = 0;

  add(generated: [number, number] | null): void {
    if (!generated) return;
    const [tokens, millis] = generated;
    this.rates.push((tokens * 1000) / millis);
    this.tokens += tokens;
    this.millis += millis;
  }

  finish(): Throughput {
    this.rates.sort((a, b) => a - b);
    return {
      count: this.rates.length,
      // Same nearest-rank rule as `percentiles`.
      p50: this.rates.length ? this.rates[Math.floor((this.rates.length - 1) / 2)] : null,
      overall: this.millis > 0 ? (this.tokens * 1000) / this.millis : null,
    };
  }
}

interface Point {
  requests: number;
  errors: number;
  /** All requests, including fast failures and client cancellations. */
  latency_ms: Percentiles;
  /** Successful requests only, for comparing how fast models complete work. */
  completed_latency_ms: Percentiles;
  ttft_ms: Percentiles;
  output_tps: Throughput;
}

/** The fields needed for request counts and timing. */
interface Observation {
  error: boolean;
  duration: number;
  firstToken: number | null;
  output: number | null;
  reasoning: number | null;
}

/** Request counts and timing without token totals; also used for per-model time series. */
class Performance {
  requests = 0;
  private errors = 0;
  private latency: Array<number> = [];
  private completedLatency: Array<number> = [];
  private ttft: Array<number> = [];
  private outputTps = new ThroughputAccumulator();

  add(item: Observation): void {
    this.requests++;
    if (item.error) this.errors++;
    this.latency.push(item.duration);
    if (!item.error) this.completedLatency.push(item.duration);
    if (item.firstToken !== null) this.ttft.push(item.firstToken);
    this.outputTps.add(generation(item.error, item.duration, item.firstToken, item.output, item.reasoning));
  }

  finish(): Point {
    return {
      requests: this.requests,
      errors: this.errors,
      latency_ms: percentiles(this.latency),
      completed_latency_ms: percentiles(this.completedLatency),
      ttft_ms: percentiles(this.ttft),
      output_tps: this.outputTps.finish(),
    };
  }
}

interface CacheRate {
  percent: number | null;
  reported: number;
}

interface Summary extends Point {
  usage: TokenTotals;
  input_cache_rate: CacheRate;
  cost: CostSummary;
  deepseek_cost: ReturnType<DeepSeekCostAccumulator["finish"]> | null;
}

type ModelRates = ReturnType<typeof modelCostRates>;

interface InputTpmPeak {
  tokens: number;
  minute_start: number;
}

/** Rows are newest first. Keep only one running sum; ties go to the earliest minute. */
class PeakInput {
  private minute: number | null = null;
  private tokens = 0n;
  private peakMinute: number | null = null;
  private peakTokens = 0n;

  add(timestamp: number, input: number | null): void {
    if (input === null || !Number.isSafeInteger(input) || input < 0) return;
    const minute = Math.floor(timestamp / MINUTE_MS) * MINUTE_MS;
    if (minute !== this.minute) {
      this.minute = minute;
      this.tokens = 0n;
    }
    this.tokens += BigInt(input);
    if (this.tokens >= this.peakTokens) {
      this.peakTokens = this.tokens;
      this.peakMinute = minute;
    }
  }

  finish(): InputTpmPeak | null {
    return this.peakMinute === null ? null : { tokens: Number(this.peakTokens), minute_start: this.peakMinute };
  }
}

type WindowSummary = Summary & { input_tpm_peak: InputTpmPeak | null };

class Accumulator {
  readonly performance = new Performance();
  private cost = new CostAccumulator();
  private deepSeekCost: DeepSeekCostAccumulator | null = null;
  private usage = Object.fromEntries(
    TOKEN_KEYS.map((key) => [key, { tokens: null, reported: 0 }])
  ) as TokenTotals;
  private cacheInput = 0;
  private cacheRead = 0;
  private cacheReported = 0;

  get requests(): number {
    return this.performance.requests;
  }

  add(item: Observation, usage: Usage, cost: ReturnType<typeof estimateRequestCost> | null, deepSeekCost: ReturnType<typeof estimateDeepSeekCost> | null): void {
    this.performance.add(item);
    this.cost.add(cost);
    if (deepSeekCost !== null) (this.deepSeekCost ??= new DeepSeekCostAccumulator()).add(deepSeekCost);
    for (const key of TOKEN_KEYS) {
      const value = usage[key];
      if (value === null) continue;
      this.usage[key].tokens = (this.usage[key].tokens ?? 0) + value;
      this.usage[key].reported++;
    }
    // Pair observations: missing cache usage must not dilute the rate, and an
    // invalid breakdown (reads above input) cannot define a meaningful hit rate.
    if (usage.input !== null && usage.input_cache_read !== null && usage.input_cache_read <= usage.input) {
      this.cacheInput += usage.input;
      this.cacheRead += usage.input_cache_read;
      this.cacheReported++;
    }
  }

  finish(): Summary {
    return {
      ...this.performance.finish(),
      usage: this.usage,
      input_cache_rate: {
        percent: this.cacheInput > 0 ? (this.cacheRead / this.cacheInput) * 100 : null,
        reported: this.cacheReported,
      },
      cost: this.cost.finish(),
      deepseek_cost: this.deepSeekCost?.finish() ?? null,
    };
  }
}

export interface MetricsReport {
  from: number;
  to: number;
  step: number;
  pricing: { credits_per_usd: number; deepseek_rates: typeof DEEPSEEK_RATE_CARD };
  summary: WindowSummary;
  models: Array<{
    model: string;
    cost_requests: Record<CostProvider, number>;
    cost_rates: ModelRates;
    deepseek_cost_rates: ReturnType<typeof deepSeekCostRates>;
  } & WindowSummary>;
  available_models: Array<string>;
  model_list_truncated: boolean;
  results: Array<Share>;
  endpoints: Array<Share>;
  trend: Array<{ start: number; end: number } & Summary>;
  /** The busiest models (at most `MODEL_TREND_LIMIT`); `null` marks a bucket without requests. */
  model_trend: Array<{ model: string; points: Array<Point | null> }>;
  truncated: boolean;
  dropped_since_start: number;
}

export interface ReportInput {
  /** Newest first; anything beyond `ROW_LIMIT` marks the report as truncated. */
  samples: Array<MetricSample>;
  availableModels: Array<string>;
  modelListTruncated: boolean;
  droppedSinceStart: number;
}

export function buildMetricsReport(window: MetricsWindow, input: ReportInput): MetricsReport {
  const { from, to, step } = window;
  const timeline: Array<Accumulator> = [];
  for (let start = from; start < to; start += step) timeline.push(new Accumulator());

  const total = new Accumulator();
  const peak = new PeakInput();
  const grouped = new Map<string, {
    summary: Accumulator;
    peak: PeakInput;
    costRates: ModelRates;
    deepSeekRates: ReturnType<typeof deepSeekCostRates>;
    costRequests: Record<CostProvider, number>;
    observations: Array<{ bucket: number } & Observation>;
  }>();
  const results = new Map<string, number>();
  const endpoints = new Map<string, number>();
  const truncated = input.samples.length > ROW_LIMIT;

  for (const sample of input.samples.slice(0, ROW_LIMIT)) {
    // The final bucket may be shorter than `step`.
    if (!(sample.ts >= from && sample.ts < to)) continue;
    const bucket = Math.floor((sample.ts - from) / step);
    const item: Observation = {
      error: !(sample.status >= 200 && sample.status < 400) || !(sample.outcome === "ok" || sample.outcome === "success"),
      duration: sample.duration_ms,
      firstToken: sample.first_token_ms,
      output: sample.output,
      reasoning: sample.reasoning,
    };
    const usage = usageOf(sample);
    const label = resultLabel(sample.status, sample.outcome);
    results.set(label, (results.get(label) ?? 0) + 1);
    endpoints.set(sample.endpoint, (endpoints.get(sample.endpoint) ?? 0) + 1);
    let group = grouped.get(sample.model);
    if (!group) {
      group = {
        summary: new Accumulator(), peak: new PeakInput(), observations: [],
        costRates: modelCostRates(sample.model), deepSeekRates: deepSeekCostRates(sample.model), costRequests: { copilot: 0, deepseek: 0 },
      };
      grouped.set(sample.model, group);
    }
    const provider = DEEPSEEK_ENDPOINTS.has(sample.endpoint) ? "deepseek" : COPILOT_ENDPOINTS.has(sample.endpoint) ? "copilot" : null;
    if (provider) group.costRequests[provider]++;
    if (provider && !isZeroUsagePlaceholder(usage)) {
      peak.add(sample.ts, usage.input);
      group.peak.add(sample.ts, usage.input);
    }
    const success = !item.error && sample.status < 300;
    const cost = success && provider === "copilot" ? estimateRequestCost(group.costRates, usage) : null;
    // The stored timestamp is completion time. Use the proxy's request start
    // for tariff selection without changing report window or bucket semantics.
    const deepSeekCost = success && provider === "deepseek" ? estimateDeepSeekCost(group.deepSeekRates, usage,
      Number.isSafeInteger(sample.duration_ms) && sample.duration_ms >= 0 && sample.duration_ms <= sample.ts ? sample.ts - sample.duration_ms : NaN) : null;
    total.add(item, usage, cost, deepSeekCost);
    timeline[bucket].add(item, usage, cost, deepSeekCost);
    group.summary.add(item, usage, cost, deepSeekCost);
    group.observations.push({ bucket, ...item });
  }

  const ranked = [...grouped].sort(
    ([nameA, a], [nameB, b]) => b.summary.requests - a.summary.requests || byName(nameA, nameB)
  );

  return {
    from,
    to,
    step,
    pricing: { credits_per_usd: CREDITS_PER_USD, deepseek_rates: DEEPSEEK_RATE_CARD },
    summary: { ...total.finish(), input_tpm_peak: peak.finish() },
    models: ranked.slice(0, MODEL_LIMIT).map(([model, group]) => ({
      model,
      cost_rates: group.costRates,
      deepseek_cost_rates: group.costRequests.deepseek ? group.deepSeekRates : null,
      cost_requests: group.costRequests,
      input_tpm_peak: group.peak.finish(),
      ...group.summary.finish(),
    })),
    available_models: input.availableModels,
    model_list_truncated: input.modelListTruncated || grouped.size > MODEL_LIMIT,
    results: shares(results),
    endpoints: shares(endpoints),
    trend: timeline.map((accumulator, index) => ({
      start: from + index * step,
      end: Math.min(from + (index + 1) * step, to),
      ...accumulator.finish(),
    })),
    model_trend: ranked.slice(0, MODEL_TREND_LIMIT).map(([model, group]) => {
      const points: Array<Performance | null> = timeline.map(() => null);
      for (const { bucket, ...item } of group.observations) {
        (points[bucket] ??= new Performance()).add(item);
      }
      return { model, points: points.map((point) => point?.finish() ?? null) };
    }),
    truncated,
    dropped_since_start: input.droppedSinceStart,
  };
}
