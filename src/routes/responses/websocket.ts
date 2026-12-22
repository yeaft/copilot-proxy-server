import WebSocket from "ws";
import { copilotBaseUrl, copilotHeaders } from "../../auth/api-config.js";
import { checkRateLimit } from "../../lib/rate-limit.js";
import { parseEventData, RequestObservation } from "../../lib/request-observation.js";
import { state } from "../../lib/state.js";
import { UPSTREAM_BODY_TIMEOUT_MS, UPSTREAM_HEADERS_TIMEOUT_MS } from "../../lib/upstream-fetch.js";
import { MEDIA_JSON_MAX_BYTES, validateCopilotResponsesMedia } from "../../services/copilot-responses-media.js";
import { isDeepseekModel } from "../../services/deepseek-completions.js";
import type { ResponsesPayload } from "../../types/responses.js";

export type Dial = (url: string, options: WebSocket.ClientOptions) => WebSocket;
const terminal = new Set(["response.completed", "response.incomplete", "response.failed", "response.cancelled", "error"]);
const idleMs = 5 * 60_000;
type Frame = Record<string, unknown> & { type: string };

function parseFrame(data: WebSocket.RawData): Frame | undefined {
  const value = parseEventData(data.toString());
  if (value && typeof value === "object" && "type" in value && typeof value.type === "string") return value as Frame;
}

/** One downstream connection owns one Copilot connection. Never replay a sent request. */
export function relayResponses(client: WebSocket, ip: string, dial: Dial = (url, options) => new WebSocket(url, options)) {
  let upstream: WebSocket | undefined;
  let modelId: string | undefined;
  let previous: string | undefined;
  let active: RequestObservation | undefined;
  let sent = false;
  let closed = false;
  let timer: NodeJS.Timeout;

  function arm(ms: number) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (active) fail(504, "upstream_timeout");
      else close(1000);
    }, ms).unref();
  }

  function close(code: number) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    upstream?.terminate();
    if (client.readyState === WebSocket.OPEN) client.close(code);
  }

  function disconnected() {
    if (closed) return;
    active?.clientClosed();
    active?.endStream(false);
    close(1000);
  }

  function error(status: number, code: string) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify({ type: "error", status, error: { code, message: code.replaceAll("_", " ") } }));
    }
  }

  function fail(status = 502, code = "copilot_websocket_failed") {
    if (closed) return;
    if (active) {
      active.finish(status === 504 ? "timeout" : "upstream_error", status);
      error(status, code);
    }
    close(1011);
  }

  function receive(data: WebSocket.RawData, binary: boolean) {
    if (closed) return;
    if (client.readyState !== WebSocket.OPEN) return disconnected();
    if (!active || !sent || binary) return fail();
    const event = parseFrame(data);
    if (!event) return fail();
    if (client.bufferedAmount > MEDIA_JSON_MAX_BYTES) return fail(502, "client_too_slow");
    // Copilot can attach internal response headers and account quota to each event.
    delete event.headers;
    delete event.copilot_quota_snapshots;
    let text: string;
    try { text = JSON.stringify(event); } catch { return fail(); }
    active.responsesEvent(event.type, event);
    client.send(text, (err) => { if (err) disconnected(); });
    if (!terminal.has(event.type)) return arm(UPSTREAM_BODY_TIMEOUT_MS);
    const result = event.response as { id?: unknown } | undefined;
    if (event.type === "response.completed") {
      previous = typeof result?.id === "string" ? result.id : undefined;
    }
    if (event.type === "response.cancelled") active.finish("cancelled", 200);
    else active.endStream(false);
    active = undefined;
    sent = false;
    arm(idleMs);
  }

  async function create(frame: Frame, observation: RequestObservation) {
    const reject = (status: number, code: string) => {
      observation.finish(status === 429 ? "http_error" : "rejected", status);
      active = undefined;
      error(status, code);
      arm(idleMs);
    };
    const id = frame.model;
    if (typeof id !== "string" || !id) return reject(400, "model_required");
    const model = state.models?.data.find((entry) => entry.id === id);
    if (!model || isDeepseekModel(id) || !Array.isArray(model.supported_endpoints) || !model.supported_endpoints.includes("ws:/responses")) {
      return reject(400, "websocket_model_not_supported");
    }
    observation.request(id, true);
    if (modelId && modelId !== id) return reject(400, "new_connection_required_for_model_change");
    if (frame.previous_response_id != null && (!previous || frame.previous_response_id !== previous)) {
      return reject(400, "previous_response_not_found");
    }
    if (frame.conversation != null || frame.response != null || frame.background || frame.store || frame.headers != null) {
      return reject(400, "unsupported_parameter");
    }
    const media = validateCopilotResponsesMedia(frame as unknown as ResponsesPayload, model, "ws");
    if ("status" in media) return reject(media.status, media.code);
    delete frame.stream;
    delete frame.background;
    frame.store = false;
    const last = Array.isArray(frame.input) ? frame.input.at(-1) : null;
    frame.initiator = ["function_call_output", "custom_tool_call_output"].includes(last?.type) ? "agent" : "user";
    let text: string;
    try { text = JSON.stringify(frame); } catch { return reject(400, "invalid_request"); }
    if (Buffer.byteLength(text) > MEDIA_JSON_MAX_BYTES) return reject(413, "request_too_large");
    try { await checkRateLimit(state); } catch { return reject(429, "rate_limit_exceeded"); }
    if (closed || client.readyState !== WebSocket.OPEN) return disconnected();
    const send = () => {
      if (closed || !upstream || active !== observation) return;
      sent = true;
      arm(UPSTREAM_HEADERS_TIMEOUT_MS);
      upstream.send(text, (err) => { if (err) fail(); });
    };
    if (upstream) {
      if (upstream.readyState !== WebSocket.OPEN) return fail();
      return send();
    }
    if (!state.copilotToken) return fail(503, "copilot_unavailable");
    modelId = id;
    const url = `${copilotBaseUrl(state).replace(/^https:/, "wss:")}/responses`;
    upstream = dial(url, {
      headers: copilotHeaders(state), handshakeTimeout: UPSTREAM_HEADERS_TIMEOUT_MS,
      maxPayload: MEDIA_JSON_MAX_BYTES, perMessageDeflate: false, followRedirects: false,
    });
    upstream.once("open", send);
    upstream.on("message", receive);
    upstream.on("error", () => fail());
    upstream.once("close", () => active ? fail() : close(1000));
  }

  arm(idleMs);
  client.on("close", disconnected);
  client.on("error", disconnected);
  client.on("message", (data, binary) => {
    if (closed) return;
    if (client.bufferedAmount > MEDIA_JSON_MAX_BYTES) return fail(502, "client_too_slow");
    // Do not mix an error for a second request into the active response stream.
    if (active) {
      active.clientClosed();
      active.endStream(false);
      return close(1008);
    }
    const frame = !binary && parseFrame(data);
    if (!frame || frame.type !== "response.create") {
      error(400, "expected_response_create");
      return close(1008);
    }
    active = new RequestObservation(ip, "responses-ws");
    arm(UPSTREAM_HEADERS_TIMEOUT_MS);
    void create(frame, active).catch(() => fail());
  });
}
