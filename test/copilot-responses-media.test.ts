import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { state } from "../src/lib/state.js";
import { app } from "../src/server.js";
import type { Model } from "../src/types/copilot.js";

const ASTRA_MODEL = "gpt-6.3-astra";
const MEDIA_MAX_BYTES = 8 * 1024 * 1024;
const MEDIA_JSON_MAX_BYTES = 16 * 1024 * 1024;
const proxyKey = "client-key";
const copilotToken = "copilot-token";
const oldAstra = "gpt-6.2-astra";
const audio = { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" };
const video = { type: "input_video", video_url: "data:video/mp4;base64,AAAA" };
const text = { type: "input_text", text: "Describe the attached media." };
const message = (...content: Array<object>) => [{ role: "user", content }];

function model(id = ASTRA_MODEL, supports: Model["capabilities"]["supports"] = {}, endpoints = ["/responses"]): Model {
  return {
    id, name: id, vendor: "OpenAI", object: "model", model_picker_enabled: true, preview: true, version: id,
    supported_endpoints: endpoints,
    capabilities: { family: id, object: "model_capabilities", tokenizer: "o200k_base", type: "chat", limits: {}, supports },
  };
}

function catalog(...data: Model[]) {
  state.models = { object: "list", data };
}

beforeEach(() => {
  state.apiKey = proxyKey;
  state.copilotToken = copilotToken;
  catalog(model(oldAstra, { vision: true }));
});
afterEach(() => {
  delete state.apiKey;
  delete state.copilotToken;
  delete state.models;
});

function post(payload: object, path = "/v1/responses", key = proxyKey) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify(payload),
  });
}

async function list() {
  const res = await app.request("/v1/models", { headers: { "x-api-key": proxyKey } });
  assert.equal(res.status, 200);
  return (await res.json()).data;
}

async function checkError(res: Response, status: number, code: string) {
  assert.equal(res.status, status);
  assert.equal((await res.json()).error.code, code);
}

const result = { object: "response", status: "completed", model: ASTRA_MODEL, output: [], usage: null };

test("an absent model is not synthesized or sent upstream, and authentication still applies", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected upstream request"); });
  assert.deepEqual((await list()).map((entry: Model) => entry.id), [oldAstra]);
  await checkError(await post({ model: ASTRA_MODEL, input: message(audio) }), 404, "model_not_found");
  await checkError(await post({ model: ASTRA_MODEL, input: "hello" }), 404, "model_not_found");
  assert.equal((await post({ model: ASTRA_MODEL, input: message(audio) }, "/v1/responses", "wrong")).status, 403);
  assert.equal(fetch.mock.callCount(), 0);
});

test("only exact model, HTTP endpoint and independently advertised media reach the provider", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(result));
  catalog(model(ASTRA_MODEL, { audio: true, video: true }, ["ws:/responses"]));
  assert.deepEqual((await list())[0].capabilities.supports, { audio: false, video: false });
  await checkError(await post({ model: ASTRA_MODEL, input: message(audio) }), 400, "unsupported_endpoint");
  catalog(model(ASTRA_MODEL, { audio: true }), model(oldAstra, { audio: true, video: true }));
  assert.deepEqual((await list())[0].capabilities.supports, { audio: true, video: false });
  assert.equal((await list())[1].capabilities, undefined);
  await checkError(await post({ model: ASTRA_MODEL, input: message(video) }), 400, "unsupported_modality");
  await checkError(await post({ model: oldAstra, input: message(audio) }), 400, "unsupported_modality");
  catalog(model(ASTRA_MODEL, { video: true }));
  await checkError(await post({ model: ASTRA_MODEL, input: message(audio) }), 400, "unsupported_modality");
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await post({ model: ASTRA_MODEL, input: message(video) })).status, 200);
  assert.equal(fetch.mock.callCount(), 1);
});

test("native JSON and SSE use the same Copilot Responses API, without rewriting fields or credentials", async (t) => {
  catalog(model(ASTRA_MODEL, { audio: true, video: true }));
  const advertised = (await list())[0];
  assert.equal(advertised.owned_by, "OpenAI");
  assert.deepEqual(advertised.capabilities.supports, { audio: true, video: true });
  const terminal = { type: "response.completed", response: result };
  const calls: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.githubcopilot.com/responses");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), `Bearer ${copilotToken}`);
    assert.equal(headers.has("x-api-key"), false);
    const payload = JSON.parse(String(init.body));
    calls.push(payload);
    if (!payload.stream) return Response.json(result);
    return new Response(`event: response.output_text.delta\ndata: {"delta":"OK"}\n\nevent: response.completed\ndata: ${JSON.stringify(terminal)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const payload = { model: ASTRA_MODEL, input: message(text, audio, video), reasoning: { effort: "low" }, store: false };
  const json = await post(payload);
  assert.equal(json.status, 200);
  assert.deepEqual(await json.json(), result);
  const streaming = { ...payload, stream: true };
  const sse = await post(streaming, "/responses");
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get("content-type") ?? "", /text\/event-stream/);
  const events = await sse.text();
  assert.match(events, /event: response.output_text.delta\ndata: \{"delta":"OK"\}/);
  assert.ok(events.includes(`data: ${JSON.stringify(terminal)}`));
  assert.deepEqual(calls, [payload, streaming]);
});

test("a terminal media event releases an upstream stream that stays open", { timeout: 3000 }, async (t) => {
  catalog(model(ASTRA_MODEL, { audio: true }));
  let markCancelled!: () => void;
  const cancelled = new Promise<void>((resolve) => { markCancelled = resolve; });
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`event: response.completed\ndata: ${JSON.stringify({ response: result })}\n\n`));
    },
    cancel: markCancelled,
  });
  t.mock.method(globalThis, "fetch", async () => new Response(source, { headers: { "content-type": "text/event-stream" } }));
  const res = await post({ model: ASTRA_MODEL, input: message(audio), stream: true });
  assert.equal(res.status, 200);
  const [events] = await Promise.all([res.text(), cancelled]);
  assert.match(events, /event: response.completed/);
});

test("malformed, misplaced, disguised and oversized media are rejected before upstream", async (t) => {
  catalog(model(ASTRA_MODEL, { audio: true, video: true }));
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(result));
  for (const input of [
    message({ ...audio, audio_url: "https://example.test/call.wav" }),
    message({ ...audio, audio_url: "data:audio/wav;base64,A!A=" }),
    message({ ...video, video_url: audio.audio_url }),
    message({ ...video, audio_url: audio.audio_url }),
    message({ type: "input_image", image_url: audio.audio_url }),
    message({ type: "input_file", filename: "call.mp4", file_data: "AAAA" }),
    [{ type: "function_call_output", call_id: "call", output: [video] }],
    [{ role: "assistant", content: [audio] }],
  ]) {
    await checkError(await post({ model: ASTRA_MODEL, input }), 400, "invalid_media");
  }
  await checkError(await post({ model: ASTRA_MODEL, input: "hello", audio_url: audio.audio_url }), 400, "invalid_media");
  await checkError(await post({ model: ASTRA_MODEL, input: "hello", modalities: ["audio"] }), 400, "unsupported_parameter");
  const max = { ...audio, audio_url: `data:audio/wav;base64,${Buffer.alloc(MEDIA_MAX_BYTES).toString("base64")}` };
  await checkError(await post({ model: ASTRA_MODEL, input: message(max, video) }), 413, "media_too_large");
  await checkError(await post({ model: ASTRA_MODEL, input: message(audio), instructions: "x".repeat(MEDIA_JSON_MAX_BYTES) }), 413, "media_too_large");
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await post({ model: ASTRA_MODEL, input: message(max) })).status, 200);
});

test("ordinary model requests continue unchanged; compatibility routes don't drop Astra media silently", async (t) => {
  catalog(model(ASTRA_MODEL), model(oldAstra, { vision: true }));
  const fetch = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, "https://api.githubcopilot.com/responses");
    return Response.json(result);
  });
  assert.equal((await post({ model: ASTRA_MODEL, messages: message(audio) }, "/v1/chat/completions")).status, 400);
  assert.equal((await post({ model: ASTRA_MODEL, messages: message(video) }, "/v1/messages")).status, 400);
  assert.equal((await post({ contents: [{ role: "user", parts: [{ inlineData: { mimeType: "video/mp4", data: "AAAA" } }] }] }, `/v1beta/models/${ASTRA_MODEL}:generateContent`)).status, 400);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await post({ model: ASTRA_MODEL, input: "text only" })).status, 200);
  assert.equal((await post({ model: oldAstra, input: message({ type: "input_image", image_url: "data:image/png;base64,AAAA" }), metadata: { type: "input_audio" } })).status, 200);
  assert.equal(fetch.mock.callCount(), 2);
});

test("provider media rejection preserves status without echoing the attachment", async (t) => {
  catalog(model(ASTRA_MODEL, { audio: true }));
  t.mock.method(globalThis, "fetch", async () => new Response(audio.audio_url, { status: 422 }));
  const res = await post({ model: ASTRA_MODEL, input: message(audio) });
  assert.equal(res.status, 422);
  const body = await res.text();
  assert.match(body, /GitHub Copilot rejected the native media request/);
  assert.ok(!body.includes(audio.audio_url));
});
