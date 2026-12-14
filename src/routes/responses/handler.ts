import type { Context } from "hono";

import { logger } from "../../lib/logger.js";
import { state } from "../../lib/state.js";
import { checkRateLimit } from "../../lib/rate-limit.js";
import { extractClientHeaders } from "../../lib/headers.js";
import {
  parseEventData,
  streamObserved,
  type RequestObservation,
} from "../../lib/request-observation.js";
import { createResponses } from "../../services/copilot-completions.js";
import {
  createDeepseekCompletion,
  isDeepseekModel,
} from "../../services/deepseek-completions.js";
import type { ResponsesPayload, ResponsesResult } from "../../types/responses.js";

export async function handleResponses(c: Context, observation: RequestObservation) {
  await checkRateLimit(state);

  let json: unknown;
  try {
    json = await c.req.json<unknown>();
  } catch (error) {
    if (c.req.raw.signal.aborted) throw error;
    return c.json({ error: { message: "Expected a valid JSON request body." } }, 400);
  }
  if (!json || typeof json !== "object" || !("model" in json) || typeof json.model !== "string" || !json.model) {
    return c.json({ error: { message: "A Responses model is required." } }, 400);
  }
  const payload = json as ResponsesPayload;
  observation.request(payload.model, payload.stream === true);

  if (isDeepseekModel(payload.model)) {
    // Set first so failures to reach DeepSeek are attributed to it too.
    observation.endpoint = "deepseek-responses";
    const response = await createDeepseekCompletion(
      "/v1/responses",
      payload as unknown as Record<string, unknown>,
      { signal: c.req.raw.signal }
    );

    // The body is relayed untouched, so usage is unknown and timing ends at the upstream headers.
    observation.finish(response.ok ? "ok" : "http_error", response.status);
    return response;
  }

  const clientHeaders = extractClientHeaders(c);
  const response = await createResponses(payload, clientHeaders, {
    signal: c.req.raw.signal,
  });

  if (isNonStreamingResult(response)) {
    logger.debug("Non-streaming responses result");
    observation.responsesResult(response);
    return c.json(response);
  }

  logger.debug("Streaming responses result");
  return streamObserved(c, observation, async (stream) => {
    for await (const sse of response) {
      // Track the first output delta, usage from the terminal event, and how the stream ended.
      observation.responsesEvent(sse.event, parseEventData(sse.data));
      await stream.writeSSE({ event: sse.event, data: sse.data });
    }
  }, { sensitive: true });
}

function isNonStreamingResult(
  response: ResponsesResult | AsyncIterable<{ event: string; data: string }>
): response is ResponsesResult {
  return Object.hasOwn(response as object, "output");
}
