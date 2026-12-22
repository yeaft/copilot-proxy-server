import type { Model } from "../types/copilot.js";
import type { ResponsesPayload } from "../types/responses.js";

export const ASTRA_MODEL = "gpt-6.3-astra";
export const MEDIA_MAX_BYTES = 8 * 1024 * 1024;
export const MEDIA_JSON_MAX_BYTES = 16 * 1024 * 1024;

type MediaKind = "audio" | "video";
type Fields = Record<string, unknown>;

export function supportsHttpResponses(model: Model | undefined): boolean {
  return Array.isArray(model?.supported_endpoints) && model.supported_endpoints.includes("/responses");
}

/** A public model name or vision support alone is not a provider capability. */
export function copilotResponsesMedia(model: Model | undefined) {
  const supports = model?.id === ASTRA_MODEL && supportsHttpResponses(model)
    ? model.capabilities?.supports : undefined;
  return { audio: supports?.audio === true, video: supports?.video === true };
}

function object(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function fileMedia(value: unknown): MediaKind | undefined {
  if (typeof value !== "string") return;
  const mime = /^(?:data:)?(audio|video)\//i.exec(value)?.[1]?.toLowerCase();
  if (mime === "audio" || mime === "video") return mime;
  if (/\.(?:mp4|mov|m4v|avi|mkv|mpeg|mpg|webm)(?:[?#].*)?$/i.test(value)) return "video";
  if (/\.(?:wav|mp3|m4a|ogg|flac|aac)(?:[?#].*)?$/i.test(value)) return "audio";
}

function partMedia(part: Fields): MediaKind | undefined {
  const inline = object(part.inlineData ?? part.inline_data);
  const file = object(part.fileData ?? part.file_data);
  const source = object(part.source);
  const kinds = [
    typeof part.type === "string" ? /^(?:(?:input|output)_)?(audio|video)(?:_url)?$/.exec(part.type)?.[1] : undefined,
    part.video_url != null || part.input_video != null || part.videoMetadata != null || part.video_metadata != null ? "video" : undefined,
    part.audio_url != null || part.input_audio != null ? "audio" : undefined,
    fileMedia(part.mime_type ?? part.mimeType ?? part.media_type),
    fileMedia(inline?.mimeType ?? inline?.mime_type), fileMedia(file?.mimeType ?? file?.mime_type),
    fileMedia(source?.media_type), fileMedia(source?.url), fileMedia(file?.fileUri ?? file?.file_uri),
    fileMedia(part.filename), fileMedia(part.file_data), fileMedia(part.file_url),
    fileMedia(object(part.image_url)?.url ?? part.image_url),
  ];
  return kinds.includes("video") ? "video" : kinds.includes("audio") ? "audio" : undefined;
}

// Only traverse request content envelopes, never tool schemas, tool arguments or metadata.
function* mediaParts(content: unknown): Generator<{ part: Fields; kind: MediaKind }> {
  const pending = [content];
  while (pending.length) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) pending.push(value[i]);
    } else {
      const part = object(value);
      if (!part) continue;
      const kind = partMedia(part);
      if (kind) yield { part, kind };
      for (const key of ["output", "parts", "content"]) {
        if (part[key] != null) pending.push(part[key]);
      }
    }
  }
}

function requestsMediaOutput(request: Fields): boolean {
  return request.audio != null || request.video != null ||
    array(request.modalities).some((value) => typeof value === "string" && /^(audio|video)$/i.test(value));
}

function misplacedMedia(request: Fields): boolean {
  return ["input_audio", "audio_url", "input_video", "video_url"].some((key) => request[key] != null);
}

export function hasCompatibilityMedia(request: object, content: unknown): boolean {
  const fields = request as Fields;
  return requestsMediaOutput(fields) || misplacedMedia(fields) || !mediaParts(content).next().done;
}

type Validation = { hasMedia: boolean } | { status: 400 | 404 | 413; message: string; code: string };

export function validateCopilotResponsesMedia(payload: ResponsesPayload, model: Model | undefined, transport: "http" | "ws" = "http"): Validation {
  const request = payload as unknown as Fields;
  if (payload.model === ASTRA_MODEL) {
    if (!model) return { status: 404, code: "model_not_found", message: "GPT-6.3 Astra is not in this GitHub Copilot account's model catalog." };
    if (transport === "http" && !supportsHttpResponses(model)) {
      return { status: 400, code: "unsupported_endpoint", message: "GitHub Copilot does not advertise HTTP Responses for this model." };
    }
  }
  if (requestsMediaOutput(request)) {
    return { status: 400, code: "unsupported_parameter", message: "This Responses route only supports native audio and video as input, not output." };
  }
  if (misplacedMedia(request)) {
    return { status: 400, code: "invalid_media", message: "Native media must be a user message content part in input." };
  }

  const capabilities = copilotResponsesMedia(model);
  let nativeParts: Set<unknown> | undefined;
  let bytes = 0;
  let hasMedia = false;
  for (const { part, kind } of mediaParts(request.input)) {
    if (!capabilities[kind]) {
      return { status: 400, code: "unsupported_modality", message: `This model does not advertise native ${kind} input on GitHub Copilot Responses.` };
    }
    nativeParts ??= new Set(array(request.input).flatMap((item) => {
      const message = object(item);
      return message?.role === "user" && (message.type === undefined || message.type === "message") ? array(message.content) : [];
    }));
    const url = part[`${kind}_url`];
    const otherUrl = part[kind === "audio" ? "video_url" : "audio_url"];
    const length = typeof url === "string" ? decodedMediaLength(url, kind) : undefined;
    if (!nativeParts.has(part) || part.type !== `input_${kind}` || otherUrl != null || part.input_audio != null || part.input_video != null || length === undefined) {
      return { status: 400, code: "invalid_media", message: `Expected a user input_${kind} part with an inline base64 ${kind}_url.` };
    }
    hasMedia = true;
    bytes += length;
    if (bytes > MEDIA_MAX_BYTES) {
      return { status: 413, code: "media_too_large", message: "Total decoded audio and video must not exceed 8 MiB." };
    }
  }
  return { hasMedia };
}

function decodedMediaLength(url: string, kind: MediaKind): number | undefined {
  const prefix = /^data:(audio|video)\/[a-z0-9][a-z0-9.+-]*;base64,/i.exec(url);
  if (!prefix || prefix[1].toLowerCase() !== kind) return;
  const data = url.slice(prefix[0].length);
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if (!data || data.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(data.slice(0, data.length - padding))) return;
  return data.length / 4 * 3 - padding;
}
