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
export const responsesMuxHeader = "X-Yeaft-Responses-Mux";
const streamIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const maxLanes = 16;
const terminal = new Set(["response.completed", "response.incomplete", "response.failed", "response.cancelled", "error"]);
const idleMs = 5 * 60_000;
type Frame = Record<string, unknown> & { type: string };

function parseFrame(data: WebSocket.RawData): Frame | undefined {
  const value = parseEventData(data.toString());
  if (value && typeof value === "object" && "type" in value && typeof value.type === "string") return value as Frame;
}

/** One lane owns one Copilot connection and its continuation state. Never replay a sent request. */
function createLane(
  client: WebSocket,
  ip: string,
  dial: Dial,
  sendClient: (text: string) => boolean,
  sendError: (status: number, code: string, streamId?: string) => void,
  onRelease: (code: number) => void,
  streamId?: string,
) {
  let upstream: WebSocket | undefined;
  let modelId: string | undefined;
  let previous: string | undefined;
  type Turn = { observation: RequestObservation; abort: AbortController; sent: boolean };
  let active: Turn | undefined;
  let closed = false;
  let timer: NodeJS.Timeout;

  function arm(ms: number) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (active) fail(504, "upstream_timeout");
      else release();
    }, ms).unref();
  }

  function dispose() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (active) {
      active.abort.abort();
      active.observation.clientClosed();
      active.observation.endStream(false);
      active = undefined;
    }
    upstream?.terminate();
  }

  function release(code = 1000) {
    if (closed) return;
    dispose();
    onRelease(code);
  }

  function fail(status = 502, code = "copilot_websocket_failed") {
    if (closed) return;
    if (active) {
      active.abort.abort();
      active.observation.finish(status === 504 ? "timeout" : status < 500 ? "rejected" : "upstream_error", status);
      active = undefined;
      sendError(status, code, streamId);
    }
    release(1011);
  }

  function receive(data: WebSocket.RawData, binary: boolean) {
    if (closed) return;
    if (!active?.sent || binary) return fail();
    const event = parseFrame(data);
    if (!event) return fail();
    // Copilot can attach internal response headers and account quota to each event.
    delete event.headers;
    delete event.copilot_quota_snapshots;
    delete event.stream_id;
    if (streamId !== undefined) event.stream_id = streamId;
    let text: string;
    try { text = JSON.stringify(event); } catch { return fail(); }
    const { observation } = active;
    observation.responsesEvent(event.type, event);
    if (!sendClient(text)) return;
    if (!terminal.has(event.type)) return arm(UPSTREAM_BODY_TIMEOUT_MS);
    const result = event.response as { id?: unknown } | undefined;
    if (event.type === "response.completed") {
      previous = typeof result?.id === "string" ? result.id : undefined;
    }
    if (event.type === "response.cancelled") observation.finish("cancelled", 200);
    else observation.endStream(false);
    active = undefined;
    arm(idleMs);
  }

  async function create(frame: Frame, turn: Turn) {
    const { observation, abort } = turn;
    const reject = (status: number, code: string) => {
      if (active !== turn) return;
      observation.finish(status === 429 ? "http_error" : "rejected", status);
      active = undefined;
      // Only retain accepted upstream lanes; invalid first turns must not pin capacity.
      if (streamId !== undefined && !upstream) release();
      else arm(idleMs);
      sendError(status, code, streamId);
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
    delete frame.stream_id;
    delete frame.stream;
    delete frame.background;
    frame.store = false;
    const last = Array.isArray(frame.input) ? frame.input.at(-1) : null;
    frame.initiator = ["function_call_output", "custom_tool_call_output"].includes(last?.type) ? "agent" : "user";
    let text: string;
    try { text = JSON.stringify(frame); } catch { return reject(400, "invalid_request"); }
    if (Buffer.byteLength(text) > MEDIA_JSON_MAX_BYTES) return reject(413, "request_too_large");
    try { await checkRateLimit(state, abort.signal); } catch { return reject(429, "rate_limit_exceeded"); }
    if (active !== turn) return;
    // ws enters CLOSING before the close event. Check after both async gaps
    // so cancellation during admission or Upgrade cannot start generation.
    if (client.readyState !== WebSocket.OPEN) return release();
    const send = () => {
      if (active !== turn || !upstream) return;
      if (client.readyState !== WebSocket.OPEN) return release();
      turn.sent = true;
      arm(UPSTREAM_HEADERS_TIMEOUT_MS);
      upstream.send(text, (err) => { if (err && active === turn) fail(); });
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
    upstream.once("close", () => active ? fail() : release());
  }

  arm(idleMs);
  return {
    get busy() { return active !== undefined; },
    get upstreamGone() { return upstream !== undefined && upstream.readyState >= WebSocket.CLOSING; },
    dispose,
    fail,
    release,
    start(frame: Frame) {
      // An error on a busy tag is terminal to the existing turn; do not start the duplicate.
      if (active) return fail(400, "stream_already_active");
      const turn = { observation: new RequestObservation(ip, "responses-ws"), abort: new AbortController(), sent: false };
      active = turn;
      arm(UPSTREAM_HEADERS_TIMEOUT_MS);
      void create(frame, turn).catch(() => { if (active === turn) fail(); });
    },
  };
}

export function relayResponses(client: WebSocket, ip: string, dial: Dial = (url, options) => new WebSocket(url, options), mux = false) {
  const lanes = new Map<string, ReturnType<typeof createLane>>();
  let closed = false;
  let idle: NodeJS.Timeout | undefined;

  function armIdle() {
    clearTimeout(idle);
    idle = setTimeout(() => close(1000), idleMs).unref();
  }

  function close(code: number) {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    legacy?.dispose();
    for (const lane of lanes.values()) lane.dispose();
    lanes.clear();
    if (client.readyState === WebSocket.OPEN) client.close(code);
  }

  function tooSlow() {
    if (legacy) legacy.fail(502, "client_too_slow");
    else close(1011);
  }

  function sendClient(text: string, legacyError = false) {
    if (closed || client.readyState !== WebSocket.OPEN) {
      close(1000);
      return false;
    }
    // Backpressure is shared by the downstream transport, not attributable to one lane.
    if (!legacyError && client.bufferedAmount > MEDIA_JSON_MAX_BYTES) {
      tooSlow();
      return false;
    }
    client.send(text, (err) => { if (err) close(1011); });
    return true;
  }

  function sendError(status: number, code: string, streamId?: string) {
    sendClient(JSON.stringify({ type: "error", stream_id: streamId, status, error: { code, message: code.replaceAll("_", " ") } }), !mux);
  }

  const legacy = mux ? undefined : createLane(client, ip, dial, sendClient, sendError, close);
  if (mux) armIdle();
  client.on("close", () => close(1000));
  client.on("error", () => close(1000));
  client.on("message", (data, binary) => {
    if (closed) return;
    if (client.bufferedAmount > MEDIA_JSON_MAX_BYTES) return tooSlow();
    if (legacy?.busy) return close(1008); // Do not mix a second request's error into a legacy turn.
    const frame = !binary && parseFrame(data);
    if (legacy) {
      if (frame && frame.type === "response.create") return legacy.start(frame);
      sendError(400, "expected_response_create");
      return close(1008);
    }
    // Without a valid tag there is no safe way to address a protocol error in-band.
    if (!frame || typeof frame.stream_id !== "string" || !streamIdPattern.test(frame.stream_id)) return close(1008);
    const id = frame.stream_id;
    let lane = lanes.get(id);
    if (frame.type === "stream.close") return lane?.release();
    if (frame.type !== "response.create") return close(1008);
    if (lane?.upstreamGone && !lane.busy) {
      lane.release();
      lane = undefined;
    }
    if (!lane) {
      const reject = (status: number, code: string) => {
        const observation = new RequestObservation(ip, "responses-ws");
        observation.identify(state.models?.data.find(entry => entry.id === frame.model)?.id);
        observation.finish(status === 429 ? "http_error" : "rejected", status);
        sendError(status, code, id);
      };
      if (frame.previous_response_id != null) return reject(400, "previous_response_not_found");
      if (lanes.size >= maxLanes) return reject(429, "stream_limit_exceeded");
      clearTimeout(idle);
      const created = createLane(client, ip, dial, sendClient, sendError, () => {
        if (lanes.get(id) !== created) return;
        lanes.delete(id);
        if (lanes.size === 0) armIdle();
      }, id);
      lanes.set(id, created);
      lane = created;
    }
    lane.start(frame);
  });
}
