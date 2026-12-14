import { boundedEvents, InspectionBuffer } from "./bounded-body-inspection.js";
import type { RequestOutcome, TokenUsage } from "./db.js";
import { isUpstreamBodyTimeoutError } from "./error.js";
import { hasResponsesOutput } from "./latency.js";
import { CLIENT_CLOSED_STATUS, parseEventData, type RequestObservation } from "./request-observation.js";

type Protocol = "chat-completions" | "messages" | "responses";
type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function tokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function hasText(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function usageFor(protocol: Protocol, value: unknown): TokenUsage | null {
  const usage = object(value);
  if (!usage) return null;
  let input: number | undefined;
  let output: number | undefined;
  let read: number | undefined;
  let write = 0;
  let reasoning: number | undefined;
  if (protocol === "chat-completions") {
    const hit = tokens(usage.prompt_cache_hit_tokens);
    const miss = tokens(usage.prompt_cache_miss_tokens);
    const cached = tokens(object(usage.prompt_tokens_details)?.cached_tokens);
    input = tokens(usage.prompt_tokens);
    read = hit ?? cached;
    if (read === undefined && input !== undefined && miss !== undefined) read = input - miss;
    if (input === undefined && read !== undefined && miss !== undefined) input = read + miss;
    if ((hit !== undefined && cached !== undefined && hit !== cached) ||
      (miss !== undefined && input !== undefined && read !== undefined && input - read !== miss)) return null;
    output = tokens(usage.completion_tokens);
    reasoning = tokens(object(usage.completion_tokens_details)?.reasoning_tokens);
  } else if (protocol === "messages") {
    const uncached = tokens(usage.input_tokens);
    read = tokens(usage.cache_read_input_tokens);
    // DeepSeek reports zero creation tokens, unlike native Anthropic.
    write = tokens(usage.cache_creation_input_tokens) ?? 0;
    if (uncached !== undefined && read !== undefined) input = uncached + read + write;
    output = tokens(usage.output_tokens);
    reasoning = tokens(object(usage.output_tokens_details)?.thinking_tokens);
  } else {
    input = tokens(usage.input_tokens);
    read = tokens(object(usage.input_tokens_details)?.cached_tokens);
    output = tokens(usage.output_tokens);
    reasoning = tokens(object(usage.output_tokens_details)?.reasoning_tokens);
  }
  // The ledger has one usage-known bit, not independent unknowns for input
  // and cache. Never silently price an absent cache split as a cold prompt.
  if (input === undefined || !Number.isSafeInteger(input) || read === undefined || read < 0 || read > input ||
    output === undefined || !Number.isSafeInteger(input + output)) return null;
  // Output is already the billable total. No separate reasoning count means
  // visible generation speed is unknown, not that no reasoning occurred.
  return { input, output, cacheRead: read, cacheWrite: write, reasoning: reasoning !== undefined && reasoning <= output ? reasoning : null };
}

function chatChoices(value: JsonObject): JsonObject[] {
  return Array.isArray(value.choices) ? value.choices.map(object).filter((choice) => choice !== undefined) : [];
}

function chatVerdict(choices: JsonObject[], failure: RequestOutcome): RequestOutcome {
  if (choices.some(({ finish_reason }) => finish_reason === "insufficient_system_resource" || finish_reason === "aborted")) return failure;
  if (choices.some(({ finish_reason }) => finish_reason === "content_filter")) return "content_filter";
  return "ok";
}

function responsesVerdict(result: JsonObject, failure: RequestOutcome, terminalType?: string): RequestOutcome {
  if (result.error || terminalType === "response.failed" || result.status === "failed" || result.status === "cancelled") return failure;
  if (result.status === "incomplete" || terminalType === "response.incomplete") {
    return object(result.incomplete_details)?.reason === "content_filter" ? "content_filter" : failure;
  }
  if (result.status === "in_progress" || result.status === "queued") return "incomplete";
  return "ok";
}

function jsonResult(protocol: Protocol, text: string, observation: RequestObservation): RequestOutcome {
  const result = object(parseEventData(text));
  if (!result) return "upstream_error";
  observation.reportUsage(usageFor(protocol, result.usage));
  if (result.error || result.type === "error") return "upstream_error";
  if (protocol === "chat-completions") return chatVerdict(chatChoices(result), "upstream_error");
  if (protocol === "messages") return result.stop_reason === "refusal" ? "content_filter" : "ok";
  return responsesVerdict(result, "upstream_error");
}

function streamInspection(protocol: Protocol, observation: RequestObservation) {
  let verdict: RequestOutcome | undefined;
  let chatFinish: RequestOutcome = "ok";
  let messageUsage: TokenUsage | null = null;
  let messageStopReason: unknown;
  let skippedFrame = false;

  const feed = boundedEvents((event, data) => {
    // Terminal protocol results are immutable, even if the upstream sends
    // unexpected trailing frames. The relay still forwards every byte.
    if (verdict !== undefined) return;
    if (protocol === "chat-completions" && event !== "error" && data.trim() === "[DONE]") {
      verdict = chatFinish;
      return;
    }
    const value = object(parseEventData(data));
    const type = event && event !== "message" ? event : value?.type;
    if (type === "error" || value?.error) {
      // Documented generation failures can carry billed usage even without a
      // successful terminator. A keepalive-timeout error may contain no usage.
      observation.reportUsage(usageFor(protocol, value?.usage));
      verdict = "stream_error";
      return;
    }
    if (!value) return;

    if (protocol === "chat-completions") {
      const choices = chatChoices(value);
      if (choices.some(({ delta }) => {
        const d = object(delta);
        return d && (hasText(d.content) || hasText(d.refusal) || (Array.isArray(d.tool_calls) && d.tool_calls.length > 0));
      })) observation.firstToken();
      if (choices.some(({ finish_reason }) => typeof finish_reason === "string" && finish_reason !== "")) {
        observation.reportUsage(usageFor(protocol, value.usage));
        const finish = chatVerdict(choices, "stream_error");
        if (finish === "stream_error") verdict = finish;
        else if (finish === "content_filter") chatFinish = finish;
      } else if (Array.isArray(value.choices) && value.choices.length === 0) {
        // Also accept a usage-only trailer from OpenAI-compatible upstreams.
        observation.reportUsage(usageFor(protocol, value.usage));
      }
    } else if (protocol === "messages") {
      if (type === "content_block_delta") {
        const delta = object(value.delta);
        if (hasText(delta?.text) || hasText(delta?.partial_json)) observation.firstToken();
      } else if (type === "content_block_start") {
        const block = object(value.content_block);
        if (hasText(block?.text) || block?.type === "tool_use") observation.firstToken();
      } else if (type === "message_delta") {
        messageUsage = usageFor(protocol, value.usage);
        messageStopReason = object(value.delta)?.stop_reason;
      } else if (type === "message_stop") {
        observation.reportUsage(messageUsage);
        verdict = messageStopReason === "refusal" ? "content_filter" : "ok";
      }
    } else if (typeof type === "string") {
      if (hasResponsesOutput(type, value.delta)) observation.firstToken();
      if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
        const result = object(value.response);
        observation.reportUsage(usageFor(protocol, result?.usage));
        verdict = responsesVerdict(result ?? {}, "stream_error", type);
      }
    }
  }, () => {
    if (verdict !== undefined) return;
    skippedFrame = true;
    // A skipped frame might have been the last message_delta. Don't report
    // an earlier provisional total in its place.
    messageUsage = null;
    messageStopReason = undefined;
  });
  return {
    feed,
    verdict: () => verdict,
    atEof: (): RequestOutcome => verdict ?? (skippedFrame ? "unverified" : "incomplete"),
    finish() {
      // An explicit final delta can carry billed usage even if the connection
      // ends before message_stop. It does not make that stream successful.
      if (verdict === undefined && hasText(messageStopReason)) observation.reportUsage(messageUsage);
    },
  };
}

/** Observe the already-normalized passthrough response without re-encoding any bytes. */
export function observeDeepseekResponse(
  response: Response,
  protocol: Protocol,
  observation: RequestObservation,
  signal: AbortSignal
): Response {
  const { body, status, statusText, headers } = response;
  if (!response.ok || !body) {
    observation.finish(response.ok ? "ok" : "http_error", status);
    return response;
  }

  const media = headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const encoding = headers.get("content-encoding")?.trim().toLowerCase();
  const inspect = !encoding || encoding === "identity";
  const isSse = media === "text/event-stream";
  const isJson = media === "application/json" || media?.endsWith("+json") === true;
  const events = inspect && isSse ? streamInspection(protocol, observation) : undefined;
  const json = inspect && isJson ? new InspectionBuffer() : undefined;
  const reader = body.getReader();
  observation.deferResponseBody(isSse ? true : isJson ? false : undefined);
  let finished = false;
  let abort: () => void;

  function finish(outcome: RequestOutcome): void {
    finished = true;
    signal.removeEventListener("abort", abort);
    events?.finish();
    observation.finish(outcome, outcome === "cancelled" ? CLIENT_CLOSED_STATUS : status);
  }

  function cancel(reason: unknown): Promise<void> {
    if (finished) return Promise.resolve();
    finish(events?.verdict() ?? "cancelled");
    const cancelled = reader.cancel(reason);
    reader.releaseLock();
    return cancelled.catch(() => {});
  }

  const relay = new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        controller.error(signal.reason);
        void cancel(signal.reason);
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    },
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (finished) return;
        finish(isUpstreamBodyTimeoutError(error) ? "timeout" : "upstream_error");
        reader.releaseLock();
        controller.error(error);
        return;
      }
      if (finished) return;
      if (chunk.done) {
        const text = json?.text(new TextDecoder());
        // For an opaque response only transport-level completion is observable.
        const outcome = text !== undefined ? jsonResult(protocol, text, observation)
          : events ? events.atEof() : "ok";
        finish(outcome);
        reader.releaseLock();
        controller.close();
      } else {
        if (events && events.verdict() === undefined) events.feed(chunk.value);
        json?.append(chunk.value);
        controller.enqueue(chunk.value);
      }
    },
    cancel,
  }, { highWaterMark: 0 });
  return new Response(relay, { status, statusText, headers });
}
