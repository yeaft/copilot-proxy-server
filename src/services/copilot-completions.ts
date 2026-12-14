import { EventSourceParserStream } from "eventsource-parser/stream";

import { copilotBaseUrl, copilotHeaders } from "../auth/api-config.js";
import { HTTPError, InvalidModelRequestError } from "../lib/error.js";
import { MEDIA_JSON_MAX_BYTES, validateCopilotResponsesMedia } from "./copilot-responses-media.js";
import { logger } from "../lib/logger.js";
import { state } from "../lib/state.js";
import { fetchModelUpstream } from "../lib/upstream-fetch.js";
import type {
  ChatCompletionsPayload,
  ChatCompletionResponse,
  Message,
} from "../types/openai.js";
import type {
  ResponsesPayload,
  ResponsesResult,
} from "../types/responses.js";

// Headers that should NOT be forwarded from client to upstream
const BLOCKED_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "cookie",
  "set-cookie",
  "origin",
  "referer",
  "te",
  "trailer",
  "upgrade",
  "proxy-authorization",
  "proxy-connection",
]);

function filterClientHeaders(
  headers?: Record<string, string>
): Record<string, string> {
  if (!headers) return {};
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!BLOCKED_HEADERS.has(key.toLowerCase())) {
      filtered[key] = value;
    }
  }
  return filtered;
}

/** Whether any message carries an image, which Copilot gates behind a vision header. */
export function hasImageInput(messages: Array<Message>): boolean {
  return messages.some(
    (x) => Array.isArray(x.content) && x.content.some((part) => part.type === "image_url")
  );
}

/** Copilot's X-Initiator: conversations with assistant/tool turns count as agent calls. */
export function initiatorFor(messages: Array<Message>): "agent" | "user" {
  return messages.some((msg) => msg.role === "assistant" || msg.role === "tool")
    ? "agent"
    : "user";
}

export interface ChatCompletionsOptions {
  /** Yield the upstream `[DONE]` sentinel instead of swallowing it. */
  forwardDone?: boolean;
  /** Cancel the upstream request when the downstream client disconnects. */
  signal?: AbortSignal;
}

export async function createChatCompletions(
  payload: ChatCompletionsPayload,
  clientHeaders?: Record<string, string>,
  options: ChatCompletionsOptions = {}
): Promise<ChatCompletionResponse | AsyncIterable<{ data: string }>> {
  if (!state.copilotToken) {
    throw new Error("Copilot token not found");
  }

  // Merge headers: client headers first, then copilot headers override auth/identity
  const headers: Record<string, string> = {
    ...filterClientHeaders(clientHeaders),
    ...copilotHeaders(state, hasImageInput(payload.messages)),
    "X-Initiator": initiatorFor(payload.messages),
  };

  const response = await fetchModelUpstream(`${copilotBaseUrl(state)}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: options.signal,
  });

  if (!response.ok) {
    logger.error("Failed to create chat completions:", response.status);
    throw new HTTPError("Failed to create chat completions", response);
  }

  if (payload.stream) {
    return parseSSEStream(response, options.forwardDone ?? false);
  }

  return (await response.json()) as ChatCompletionResponse;
}

async function* parseSSEStream(
  response: Response,
  forwardDone: boolean
): AsyncIterable<{ data: string }> {
  if (!response.body) {
    throw new Error("Response body is null");
  }

  const parser = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(
    new EventSourceParserStream()
  );

  const reader = parser.getReader();
  let completed = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }

      if (value.data === "[DONE]") {
        if (forwardDone) yield { data: value.data };
        completed = true;
        break;
      }

      yield { data: value.data };
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

export function isNonStreamingResponse(
  response: ChatCompletionResponse | AsyncIterable<{ data: string }>
): response is ChatCompletionResponse {
  return "choices" in response && !Symbol.asyncIterator;
}

// ---------------------------------------------------------------------------
// Codex / Responses API support
// ---------------------------------------------------------------------------

/**
 * Determine whether a model should route through the /responses endpoint.
 * Prefers /responses whenever the upstream model advertises support for it
 * (even when /chat/completions is also available).
 * Falls back to a name-based heuristic (codex models) when model metadata
 * isn't cached yet.
 */
export function shouldUseResponsesApi(model: string): boolean {
  const m = state.models?.data.find((x) => x.id === model);
  if (m?.supported_endpoints && m.supported_endpoints.length > 0) {
    return m.supported_endpoints.includes("/responses");
  }
  // Fallback heuristic when model metadata is unavailable
  return model.includes("-codex");
}

/**
 * Whether a model accepts `reasoning` settings. Every /responses chat model
 * Copilot lists today advertises `reasoning_effort`; unknown models are assumed
 * to, matching the name-based routing fallback above.
 */
export function modelSupportsReasoning(model: string): boolean {
  const m = state.models?.data.find((x) => x.id === model);
  if (!m) return true;
  return (m.capabilities.supports.reasoning_effort?.length ?? 0) > 0;
}

export interface ResponsesRequestOptions {
  /** Send Copilot's vision header (required when the input contains images). */
  vision?: boolean;
  /** Copilot X-Initiator header; defaults to "user". */
  initiator?: "agent" | "user";
  /** Cancel the upstream request when the downstream client disconnects. */
  signal?: AbortSignal;
}

/**
 * Send a request to the upstream /responses endpoint.
 * Returns either a parsed ResponsesResult (non-streaming) or an async iterable
 * of raw SSE events with { event, data } for streaming.
 */
export async function createResponses(
  payload: ResponsesPayload,
  clientHeaders?: Record<string, string>,
  options: ResponsesRequestOptions = {}
): Promise<ResponsesResult | AsyncIterable<{ event: string; data: string }>> {
  const model = state.models?.data.find((entry) => entry.id === payload.model);
  const media = validateCopilotResponsesMedia(payload, model);
  if ("status" in media) {
    throw new InvalidModelRequestError(media.status, media.code, media.message);
  }
  if (!state.copilotToken) {
    throw new Error("Copilot token not found");
  }

  const headers: Record<string, string> = {
    ...filterClientHeaders(clientHeaders),
    ...copilotHeaders(state, options.vision ?? false),
    "X-Initiator": options.initiator ?? "user",
  };

  const body = JSON.stringify(payload);
  // Limit the media payload we send upstream, not the raw HTTP ingress.
  if (media.hasMedia && Buffer.byteLength(body) > MEDIA_JSON_MAX_BYTES) {
    throw new InvalidModelRequestError(413, "media_too_large", "Media request JSON must not exceed 16 MiB.");
  }
  const response = await fetchModelUpstream(`${copilotBaseUrl(state)}/responses`, {
    method: "POST",
    headers,
    body,
    signal: options.signal,
    redirect: media.hasMedia ? "error" : undefined,
  });

  if (!response.ok) {
    logger.error("Failed to create responses:", response.status);
    if (media.hasMedia) {
      await response.body?.cancel().catch(() => {});
      throw new HTTPError("Copilot rejected a native media request", new Response(
        "GitHub Copilot rejected the native media request.", { status: response.status }
      ));
    }
    throw new HTTPError("Failed to create responses", response);
  }

  if (payload.stream) {
    return parseSSEStreamWithEvent(response, media.hasMedia);
  }

  return (await response.json()) as ResponsesResult;
}

/** Parse SSE stream preserving event type (needed for Responses API) */
async function* parseSSEStreamWithEvent(
  response: Response,
  stopAtTerminal: boolean
): AsyncIterable<{ event: string; data: string }> {
  if (!response.body) {
    throw new Error("Response body is null");
  }

  const parser = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(
    new EventSourceParserStream()
  );

  const reader = parser.getReader();
  let completed = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }

      if (value.data === "[DONE]") {
        completed = true;
        break;
      }

      const event = value.event || "";
      yield { event, data: value.data };
      // Release media streams on a terminal event, even if the provider keeps the socket open.
      if (stopAtTerminal && ["response.completed", "response.failed", "response.incomplete"].includes(event)) break;
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
