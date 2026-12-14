import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";

import { closeDatabase, getDb, initDatabase, readMetricSamples } from "../src/lib/db.js";
import { buildMetricsReport } from "../src/lib/metrics-report.js";
import { state } from "../src/lib/state.js";
import { completionRoutes } from "../src/routes/chat-completions/route.js";
import { messageRoutes } from "../src/routes/messages/route.js";
import { responsesRoutes } from "../src/routes/responses/route.js";

const chat = "/v1/chat/completions";
const messages = "/v1/messages";
const responses = "/v1/responses";
const paths = [chat, messages, responses] as const;
const app = new Hono();
app.route(chat, completionRoutes);
app.route(messages, messageRoutes);
app.route(responses, responsesRoutes);
const originalKey = state.deepseekApiKey;
let dataDir: string;
before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "copilot-proxy-deepseek-usage-"));
  await initDatabase(dataDir);
  state.deepseekApiKey = "offline-test-key";
});
beforeEach(() => getDb().exec("DELETE FROM usage_logs"));
after(async () => {
  state.deepseekApiKey = originalKey;
  closeDatabase();
  await rm(dataDir, { recursive: true, force: true });
});

type Row = Record<string, string | number | null>;
async function rows(): Promise<Row[]> {
  await setImmediate(); // Preserve the logger's asynchronous write boundary.
  return (getDb().prepare(`SELECT endpoint, model, status, outcome, stream, usage_known, ttfb_ms,
    prompt_tokens, completion_tokens, cached_prompt_tokens, cache_write_prompt_tokens, reasoning_tokens
    FROM usage_logs ORDER BY id`).all() as Row[]).map((row) => ({ ...row }));
}

function measured(row: Row): unknown[] {
  return [row.usage_known, row.prompt_tokens, row.completion_tokens, row.cached_prompt_tokens, row.cache_write_prompt_tokens, row.reasoning_tokens];
}

const chatUsage = {
  prompt_tokens: 600, prompt_cache_hit_tokens: 512, prompt_cache_miss_tokens: 88, completion_tokens: 12,
  completion_tokens_details: { reasoning_tokens: 5 },
};
// Messages and Responses numbers below are from their guides' published
// usage examples; Chat wire fixtures are constructed from the API reference.
const messageUsage = { input_tokens: 2912, cache_creation_input_tokens: 0, cache_read_input_tokens: 256, output_tokens: 52 };
const responsesUsage = {
  input_tokens: 3475, input_tokens_details: { cached_tokens: 512 }, output_tokens: 54,
  output_tokens_details: { reasoning_tokens: 20 },
};
const data = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const done = "data: [DONE]\n\n";
const event = (type: string, fields: object = {}) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...fields })}\r\n\r\n`;
const chatChunk = (delta: object, finish_reason: string | null = null, usage?: object) => data({
  object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], usage,
});

function post(path: string, stream: boolean, signal?: AbortSignal, extra: object = {}) {
  const payload = {
    model: "deepseek-flash", stream,
    ...(path === responses ? { input: "hi" } : { messages: [{ role: "user", content: "hi" }] }),
    ...extra,
  };
  return app.request(path, {
    method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json" }, signal,
  });
}

const headers = (stream: boolean) => ({
  "content-type": stream ? "Text/Event-Stream; charset=utf-8" : "application/json; charset=utf-8",
  "cache-control": "no-cache", "x-request-id": "offline-test",
});

function source(text: string, stream: boolean, fragmented = false, status = 200) {
  const bytes = Buffer.from(text);
  let offset = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) { controller.close(); return; }
      const end = fragmented ? offset + 1 : bytes.length;
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 }), { status, statusText: "Upstream", headers: headers(stream) });
}

function useUpstream(t: TestContext, upstream: Response) {
  return t.mock.method(globalThis, "fetch", async () => upstream);
}

async function expectForwarded(response: Response, text: string, stream: boolean, status = 200) {
  assert.equal(response.status, status);
  assert.equal(response.statusText, "Upstream");
  assert.deepEqual(Object.fromEntries(response.headers), headers(stream));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(text));
}

const protocols = [
  [chat, "deepseek-chat-completions", { object: "chat.completion", choices: [{ finish_reason: "stop" }], usage: chatUsage },
    ": keep-alive\r\n\r\n" + chatChunk({ content: "答" }) + chatChunk({}, "stop", chatUsage) + done,
    [1, 600, 12, 512, 0, 5], 0.00014624],
  [messages, "deepseek-messages", { type: "message", stop_reason: "end_turn", usage: messageUsage },
    event("message_start", { message: { usage: { ...messageUsage, input_tokens: 7, output_tokens: 0 } } }) +
    event("content_block_delta", { delta: { type: "text_delta", text: "答" } }) +
    event("message_delta", { usage: { ...messageUsage, output_tokens: 10 } }) +
    event("message_delta", { delta: { stop_reason: "end_turn" }, usage: messageUsage }) + event("message_stop"),
    [1, 3168, 52, 256, 0, null], 0.00312512],
  [responses, "deepseek-responses", { object: "response", status: "completed", usage: responsesUsage },
    event("response.created", { response: { status: "in_progress", usage: null } }) +
    event("response.output_text.delta", { delta: "答" }) +
    event("response.completed", { response: { status: "completed", usage: responsesUsage } }),
    [1, 3475, 54, 512, 0, 20], 0.00318924],
] as const;

for (const [path, endpoint, json, sse, usage, cny] of protocols) {
  for (const stream of [false, true]) {
    test(`${endpoint} observes ${stream ? "SSE" : "JSON"} completely, exactly once`, async (t) => {
      const text = stream ? "\uFEFF" + sse : "\r\n\n" + JSON.stringify(json) + "\n";
      const upstream = source(text, stream, true, 202);
      const fetch = useUpstream(t, upstream);
      const extra = path === chat && stream ? { stream_options: { include_usage: false } } : {};
      const response = await post(path, stream, undefined, extra);
      assert.deepEqual(await rows(), [], "headers are not a completed response");
      await expectForwarded(response, text, stream, 202);
      const recorded = await rows();
      assert.equal(recorded.length, 1);
      const [row] = recorded;
      assert.deepEqual([row.endpoint, row.model, row.status, row.outcome, row.stream], [endpoint, "deepseek-flash", 202, "ok", +stream]);
      assert.equal(Number(row.ttfb_ms) > 0, stream);
      assert.deepEqual(measured(row), usage);
      // Exercise the same SQLite read and aggregation used by the worker.
      // Pin the completion calendar so the test is not tied to wall time.
      getDb().exec("UPDATE usage_logs SET timestamp = '2026-12-14 00:20:00'");
      const from = Date.parse("2026-12-14T00:20:00Z");
      const window = { from, to: from + 60_000, step: 60_000 };
      const report = buildMetricsReport(window, { ...readMetricSamples(window, 10, 10), droppedSinceStart: 0 });
      assert.equal(report.summary.cost.usd, null);
      assert.equal(report.summary.deepseek_cost?.cny, cny);
      if (usage[5] === null) assert.equal(report.summary.output_tps.p50, null);
      assert.equal(upstream.body!.locked, false);
      assert.equal(fetch.mock.callCount(), 1);
      const request = (fetch.mock.calls[0].arguments as unknown as [string, RequestInit])[1];
      assert.deepEqual(JSON.parse(String(request.body)), {
        model: "deepseek-flash", stream,
        ...(path === responses ? { input: "hi" } : { messages: [{ role: "user", content: "hi" }] }),
        ...extra,
      });
    });
  }
}

for (const [name, usage, cacheRead] of [
  ["nested hit", { prompt_tokens: 9, prompt_tokens_details: { cached_tokens: 6 } }, 6],
  ["explicit zero hit", { prompt_tokens: 9, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 9 }, 0],
  ["miss-only split", { prompt_tokens: 9, prompt_cache_miss_tokens: 5 }, 4],
  ["missing split", { prompt_tokens: 9 }, undefined],
  ["contradictory split", { prompt_tokens: 9, prompt_cache_hit_tokens: 6, prompt_cache_miss_tokens: 5 }, undefined],
  ["malformed split", { prompt_tokens: 9, prompt_cache_hit_tokens: 10 }, undefined],
] as const) {
  test(`DeepSeek Chat treats ${name} correctly`, async (t) => {
    useUpstream(t, source(JSON.stringify({ usage: { ...usage, completion_tokens: 2 } }), false));
    await (await post(chat, false)).arrayBuffer();
    const [row] = await rows();
    assert.deepEqual(measured(row).slice(0, 4), cacheRead === undefined ? [0, 0, 0, 0] : [1, 9, 2, cacheRead]);
  });
}

test("deferred usage writes keep request completion time and preserve the off-peak estimate across 09:00", async (t) => {
  let now = Date.parse("2026-12-14T00:59:59.900Z");
  t.mock.method(Date, "now", () => now);
  useUpstream(t, source(JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: chatUsage }), false));
  const response = await post(chat, false);
  now += 900;
  await response.arrayBuffer(); // Completion: 09:00:00.800 Beijing.
  now += 210; // The deferred write must not stamp 09:00:01 (or SQLite's wall clock).
  assert.equal((await rows()).length, 1);
  const from = Date.parse("2026-12-14T01:00:00Z");
  const window = { from, to: from + 2_000, step: 1_000 };
  const samples = readMetricSamples(window, 10, 10);
  assert.deepEqual(samples.samples.map(({ ts, duration_ms }) => [ts, duration_ms]), [[from, 900]]);
  const report = buildMetricsReport(window, { ...samples, droppedSinceStart: 0 });
  assert.deepEqual(report.trend.map((bucket) => bucket.deepseek_cost?.cny ?? null), [0.00014624, null]);
});

for (const [name, path, stream, text, outcome, known] of [
  ["Chat finish without DONE", chat, true, chatChunk({}, "stop", chatUsage), "incomplete", 1],
  ["Chat BOM before DONE", chat, true, "\uFEFF" + done, "ok", 0],
  ["Chat DONE without usage", chat, true, chatChunk({}, "stop") + done, "ok", 0],
  ["Chat unframed DONE at EOF", chat, true, "data: [DONE]\n", "incomplete", 0],
  ["Chat inference abort", chat, true, chatChunk({}, "aborted", chatUsage), "stream_error", 1],
  ["Chat filter", chat, true, chatChunk({}, "content_filter", chatUsage) + done, "content_filter", 1],
  ["Chat generation error", chat, true, data({ choices: [], error: { message: "aborted" }, usage: chatUsage }), "stream_error", 1],
  ["Messages initial usage only", messages, true, event("message_start", { message: { usage: messageUsage } }) + event("message_stop"), "ok", 0],
  ["Messages missing STOP", messages, true, event("message_delta", { usage: messageUsage }), "incomplete", 0],
  ["Messages final usage without STOP", messages, true, event("message_delta", { delta: { stop_reason: "end_turn" }, usage: messageUsage }), "incomplete", 1],
  ["Messages unknown final delta", messages, true, event("message_delta", { usage: messageUsage }) + event("message_delta") + event("message_stop"), "ok", 0],
  ["Messages untyped timeout", messages, true, data({ error: { message: "timeout" } }), "stream_error", 0],
  ["Messages generation error", messages, true, event("error", { error: { message: "aborted" }, usage: messageUsage }), "stream_error", 1],
  ["Messages refusal", messages, false, JSON.stringify({ stop_reason: "refusal", usage: messageUsage }), "content_filter", 1],
  ["Responses nonterminal usage", responses, true, event("response.in_progress", { response: { usage: responsesUsage } }), "incomplete", 0],
  ["Responses failed", responses, true, event("response.failed", { response: { status: "failed", usage: responsesUsage, error: { code: "server_error" } } }), "stream_error", 1],
  ["Responses incomplete", responses, true, event("response.incomplete", { response: { status: "incomplete", usage: responsesUsage } }), "stream_error", 1],
  ["Responses filter", responses, true, event("response.completed", { response: { status: "incomplete", incomplete_details: { reason: "content_filter" }, usage: responsesUsage } }), "content_filter", 1],
  ["Responses failed JSON", responses, false, JSON.stringify({ status: "failed", error: {}, usage: responsesUsage }), "upstream_error", 1],
  ["Responses malformed JSON", responses, false, "{", "upstream_error", 0],
] as const) {
  test(`DeepSeek ${name} yields ${outcome}`, async (t) => {
    useUpstream(t, source(text, stream));
    await expectForwarded(await post(path, stream), text, stream);
    const recorded = await rows();
    assert.deepEqual(recorded.map((row) => [row.status, row.outcome, row.usage_known]), [[200, outcome, known]]);
  });
}

for (const fragmented of [false, true]) {
  test(`Messages freezes the terminal usage before a trailing error (${fragmented ? "later chunk" : "same chunk"})`, async (t) => {
    const text = event("message_delta", { delta: { stop_reason: "end_turn" }, usage: messageUsage }) + event("message_stop") +
      event("error", { error: { message: "unexpected trailing error" }, usage: { ...messageUsage, output_tokens: 99 } });
    useUpstream(t, source(text, true, fragmented));
    await expectForwarded(await post(messages, true), text, true);
    const [row] = await rows();
    assert.equal(row.outcome, "ok");
    assert.deepEqual(measured(row), [1, 3168, 52, 256, 0, null]);
  });
}

test("an oversized Responses terminal event is relayed intact but its outcome remains unverified", async (t) => {
  const text = event("response.completed", { response: { status: "completed", output: "x".repeat(2 * 1024 * 1024), usage: responsesUsage } });
  useUpstream(t, source(text, true));
  await expectForwarded(await post(responses, true), text, true);
  assert.deepEqual((await rows()).map((row) => [row.outcome, row.usage_known]), [["unverified", 0]]);
});

test("oversized SSE frames and JSON are forwarded intact; only SSE can recover later usage", async (t) => {
  const huge = "x".repeat(2 * 1024 * 1024);
  const sse = `data: ${huge}\n\n` + chatChunk({}, "stop", chatUsage) + done;
  const json = JSON.stringify({ payload: huge, usage: chatUsage });
  const fetch = useUpstream(t, source(sse, true));
  fetch.mock.mockImplementationOnce(async () => source(json, false), 1);
  await expectForwarded(await post(chat, true), sse, true);
  await expectForwarded(await post(chat, false), json, false);
  assert.deepEqual((await rows()).map((row) => [row.outcome, row.usage_known]), [["ok", 1], ["ok", 0]]);
});

test("native HTTP preserves 202, headers and SSE while recording usage and a real client disconnect", async () => {
  const delta = chatChunk({ content: "offline" });
  const terminal = chatChunk({}, "stop", chatUsage) + done;
  let calls = 0;
  let upstreamClosed = false;
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(202, "Accepted upstream", headers(true));
    if (++calls === 1) res.end(delta + terminal);
    else {
      res.once("close", () => { upstreamClosed = true; });
      res.write(delta);
    }
  });
  const proxy = createServer(getRequestListener(app.fetch));
  const previousHost = process.env.DEEPSEEK_HOST;
  const listen = async (server: Server) => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  };
  const close = (server: Server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  try {
    process.env.DEEPSEEK_HOST = await listen(upstream);
    const url = await listen(proxy);
    const send = (signal: AbortSignal) => fetch(url + chat, {
      method: "POST", headers: { "content-type": "application/json" }, signal,
      body: JSON.stringify({ model: "deepseek-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const complete = await send(AbortSignal.timeout(5_000));
    assert.equal(complete.status, 202);
    for (const [name, value] of Object.entries(headers(true))) assert.equal(complete.headers.get(name), value);
    assert.equal(await complete.text(), delta + terminal);

    const abort = new AbortController();
    const partial = await send(AbortSignal.any([abort.signal, AbortSignal.timeout(5_000)]));
    const reader = partial.body!.getReader();
    assert.equal((await reader.read()).done, false);
    abort.abort();
    await assert.rejects(reader.read(), { name: "AbortError" });
    reader.releaseLock();

    const deadline = Date.now() + 5_000;
    let recorded = await rows();
    while ((!upstreamClosed || recorded.length < 2) && Date.now() < deadline) {
      await sleep(10);
      recorded = await rows();
    }
    assert.ok(upstreamClosed, "disconnect should close the held upstream response");
    assert.equal(calls, 2);
    assert.deepEqual(recorded.map((row) => [row.status, row.outcome, row.usage_known, row.cached_prompt_tokens]),
      [[202, "ok", 1, 512], [499, "cancelled", 0, 0]]);
  } finally {
    if (previousHost === undefined) delete process.env.DEEPSEEK_HOST;
    else process.env.DEEPSEEK_HOST = previousHost;
    await close(proxy);
    await close(upstream);
  }
});

for (const mode of ["body cancel", "signal abort", "read error", "body timeout", "cancel after DONE"] as const) {
  test(`relay releases its only upstream reader on ${mode}`, async (t) => {
    let upstreamController!: ReadableStreamDefaultController<Uint8Array>;
    let pulls = 0;
    const onCancel = t.mock.fn();
    const upstream = new Response(new ReadableStream({
      start(controller) { upstreamController = controller; },
      pull() { pulls++; },
      cancel: onCancel,
    }, { highWaterMark: 0 }), { headers: headers(true) });
    useUpstream(t, upstream);
    const abort = new AbortController();
    const response = await post(chat, true, abort.signal);
    assert.equal(pulls, 0, "observer must not prefetch");
    const bodyReader = response.body!.getReader();
    const first = mode === "cancel after DONE" ? chatChunk({}, "stop", chatUsage) + done : chatChunk({ content: "first" });
    const bytes = Buffer.from(first);
    const read = bodyReader.read();
    await setImmediate();
    assert.equal(pulls, 1);
    upstreamController.enqueue(bytes);
    assert.strictEqual((await read).value, bytes, "relay must hand off the original upstream chunk");
    assert.deepEqual(await rows(), []);
    assert.equal(pulls, 1, "observer must wait for further downstream demand");
    const error = mode === "body timeout" ? new TypeError("terminated", { cause: { code: "UND_ERR_BODY_TIMEOUT" } }) : new Error("disconnected");
    const pending = bodyReader.read();
    await setImmediate();
    assert.equal(pulls, 2);
    let expected = "cancelled";
    if (mode === "body cancel" || mode === "cancel after DONE") {
      await bodyReader.cancel(error);
      assert.equal((await pending).done, true);
      if (mode === "cancel after DONE") expected = "ok";
    } else if (mode === "signal abort") {
      abort.abort(error);
      await assert.rejects(pending, (caught) => caught === error);
    } else {
      upstreamController.error(error);
      await assert.rejects(pending, (caught) => caught === error);
      expected = mode === "body timeout" ? "timeout" : "upstream_error";
    }
    bodyReader.releaseLock();
    assert.equal(upstream.body!.locked, false);
    assert.equal(onCancel.mock.callCount(), expected === "timeout" || expected === "upstream_error" ? 0 : 1);
    assert.deepEqual((await rows()).map((row) => [row.status, row.outcome, row.usage_known]), [
      [expected === "cancelled" ? 499 : 200, expected, mode === "cancel after DONE" ? 1 : 0],
    ]);
  });
}

test("an unsupported content encoding is not inspected or changed", async (t) => {
  const text = chatChunk({}, "stop", chatUsage) + done;
  useUpstream(t, new Response(text, { headers: { ...headers(true), "content-encoding": "custom" } }));
  const response = await post(chat, true);
  assert.equal(response.headers.get("content-encoding"), "custom");
  assert.equal(await response.text(), text);
  assert.deepEqual((await rows()).map((row) => [row.outcome, row.usage_known]), [["ok", 0]]);
});

test("HTTP errors retain their status, headers, body and unknown usage", async (t) => {
  for (const path of paths) {
    const text = JSON.stringify({ error: { message: "Rate limited" }, usage: chatUsage });
    const fetch = useUpstream(t, source(text, false, false, 429));
    await expectForwarded(await post(path, true), text, false, 429);
    fetch.mock.restore();
  }
  assert.deepEqual((await rows()).map((row) => [row.endpoint, row.status, row.outcome, row.usage_known]),
    protocols.map(([, endpoint]) => [endpoint, 429, "http_error", 0]));
});
