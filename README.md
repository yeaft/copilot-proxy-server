# CopilotProxyServer

A standalone proxy server that exposes GitHub Copilot's LLM capabilities through multiple standard API formats. Supports **Chat Completions**, **Messages**, and **Gemini-style** compatible endpoints — allowing you to use Copilot-provided models with your existing tools and SDKs.

Run on any server (including headless machines without GUI) via Docker — no VS Code required.

## Features

- **Multi-format API support** — Chat Completions (`/v1/chat/completions`), Messages (`/v1/messages`), and Gemini-style (`/v1/models/{model}:...`) endpoints
- **Automatic format translation** — Messages and Gemini-style requests are transparently converted to the Copilot wire format
- **Streaming support** — Full SSE streaming for all API formats
- **Token management** — Automatic Copilot token refresh, no manual intervention needed
- **Usage tracking** — Built-in SQLite database records every model request: outcome (including failures and cancellations), latency, first token, and token usage per model
- **Dashboard** — Analytics dashboard with llm-proxy's design and metrics, behind a sign-in page
- **Rate limiting** — Optional per-request rate limiting
- **API key authentication** — Optional API key protection with timing-safe comparison
- **Docker ready** — Multi-stage Dockerfile with health checks

## Prerequisites

- **Node.js** >= 22.5.0
- A **GitHub account** with an active **GitHub Copilot** subscription

## Quick Start

### 1. Install dependencies

```bash
npm install
```

### 2. Authenticate with GitHub

You need a GitHub OAuth token obtained via Device Flow (starts with `ghu_`).

> **Important**: Personal Access Tokens (PAT) created from GitHub Settings **cannot** be used. Only tokens obtained through the OAuth Device Flow have Copilot API access.

**Option A: Device Flow (recommended)**

```bash
npm run auth
```

This will display a device code. Open https://github.com/login/device in your browser and enter the code to authorize. The token will be saved automatically to `~/.local/share/copilot-proxy/github_token`.

**Option B: Environment variable**

If you already have a Device Flow token:

```bash
export GITHUB_TOKEN=ghu_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

### 3. Configure

```bash
cp .env.example .env
```

Edit `.env` and fill in your configuration. See [Environment Variables](#environment-variables) for details.

### 4. Run

```bash
# Development mode (hot reload)
npm run dev

# Production mode
npm run build && npm start
```

### 5. Docker

**Use the pre-built image (recommended):**

```bash
docker run -d \
  --name copilot-proxy \
  -p 6628:6628 \
  -e GITHUB_TOKEN=ghu_xxxx \
  -e API_KEY=your-api-key \
  -v copilot-data:/app/data \
  ghcr.io/yeaft/copilot-proxy-server:latest
```

**Or build from source:**

```bash
docker build -t copilot-proxy .
docker run -d \
  --name copilot-proxy \
  -p 6628:6628 \
  -e GITHUB_TOKEN=ghu_xxxx \
  -e API_KEY=your-api-key \
  -v copilot-data:/app/data \
  copilot-proxy
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `GITHUB_TOKEN` | — | GitHub OAuth token (obtained via Device Flow, starts with `ghu_`) |
| `API_KEY` | — | API key for client authentication. If set, all API endpoints require it |
| `ACCOUNT_TYPE` | `individual` | Copilot account type: `individual`, `business`, or `enterprise` |
| `PORT` | `6628` | Server listen port |
| `VERBOSE` | `false` | Enable verbose debug logging |
| `VSCODE_VERSION` | `1.109.2` | VS Code version to emulate in request headers |
| `RATE_LIMIT_SECONDS` | — | Minimum interval between requests (seconds) |
| `DASHBOARD_USER` | `admin` | Dashboard sign-in username |
| `DASHBOARD_PASS` | `admin` | Dashboard sign-in password (change it if the port is reachable from other machines) |
| `DATA_DIR` | `~/.local/share/copilot-proxy` | Directory for storing tokens and usage database |

## Authentication

When `API_KEY` is set, all API endpoints (except health check `GET /`) require authentication:

```bash
# Via Authorization header
curl -H "Authorization: Bearer YOUR_API_KEY" ...

# Via x-api-key header
curl -H "x-api-key: YOUR_API_KEY" ...

# Via Google SDK-style header (Gemini REST methods only)
curl -H "x-goog-api-key: YOUR_API_KEY" ...
```

If `API_KEY` is not set, no client authentication is required (suitable for local or internal network use).

## API Endpoints

For every model request (Copilot and direct DeepSeek), the proxy waits up to 120 seconds for upstream HTTP response headers. If no headers arrive, it cancels that attempt and returns HTTP `504` with error code `upstream_headers_timeout`. The proxy does not retry; clients decide whether to retry. Once upstream headers arrive, this timeout no longer applies to the response body or SSE stream.

### Responses over WebSocket (Copilot)

Use `wss://your-proxy/v1/responses` (alias `/responses`) with the same `Authorization: Bearer <proxy-key>` or `x-api-key` header as HTTP. Do not put keys in URLs. Use a configured `API_KEY` on shared networks. For direct TLS, set **both** `TLS_CERT_FILE` (PEM chain) and `TLS_KEY_FILE` (PEM key); the same port then serves HTTPS and WSS. Otherwise use a TLS reverse proxy forwarding HTTP/1.1 `Upgrade` and `Connection` headers to the internal HTTP/WS listener. Plain `ws://` is for trusted local links only. Existing POST/SSE clients are not automatically switched.

1. Check `GET /v1/models` for `ws:/responses` in the selected model's `supported_endpoints`. This is a Copilot catalog declaration, not a live connectivity test. Direct DeepSeek is HTTP-only. Native Astra audio/video requires the existing HTTP media capability checks as well as WebSocket support.
2. Upgrade the connection. A `101` confirms only the proxy handshake. The first valid `response.create` opens a dedicated, certificate-verified WSS connection to Copilot `/responses`. For example (a real generation can consume quota):

```json
{"type":"response.create","model":"<model-id>","store":false,"input":"Reply OK"}
```

3. Read JSON events until `response.completed` (or `response.incomplete`, `response.failed`, `response.cancelled`, `error`). Continue on the same connection with the same model, the **last completed** `response.id` and only the new input:

```json
{"type":"response.create","model":"<model-id>","previous_response_id":"<response.id>","input":"Now reply DONE"}
```

By default, there is one request at a time; overlapping turns close the socket (1008). Use a separate socket per conversation, or negotiate named streams below. Stored conversations and background jobs are unsupported. Frames are limited to 16 MiB. Close to abort. Timeouts: 5 min idle between turns, 120 s for setup/first event, 15 min between events. On reconnect start with full context, not a stale ID. No automatic replay or HTTP fallback: after a disconnect execution may already have started. Usage is tracked per turn (`responses-ws`), not per connection.

**Optional multiplexing:** Send `X-Yeaft-Responses-Mux: 1` on the upgrade and only use multiplexing if the `101` response echoes `X-Yeaft-Responses-Mux: 1`. Add a top-level `stream_id` matching `[A-Za-z0-9_-]{1,64}` to every `response.create`. No unnamed/default turns can be mixed in; malformed or unsupported protocol frames close the socket (1008). Every event and in-band error has the proxy-assigned top-level `stream_id`. IDs are case-sensitive and are not forwarded to Copilot.

Each name has its own upstream WebSocket, model and last completed `response.id`. Different names can run concurrently; serialize turns on the same name. An overlapping create on a busy name aborts that lane with a tagged `stream_already_active` error and does not run the duplicate. At most 16 lanes (busy or retained idle) are allowed per downstream connection; further new lanes get a tagged 429 `stream_limit_exceeded`. Send `{"type":"stream.close","stream_id":"<name>"}` to abort and release just that lane at any time (no reply). Use a fresh ID for a replacement lane: already queued events from a cancelled lane can still arrive. Closing the downstream socket aborts all lanes.

An upstream transport failure or timeout during a turn is tagged and releases that lane. Upstream closure or 5 min of lane idleness can release an inactive lane silently. Once released, that name has no continuation state: a create with `previous_response_id` fails with tagged `previous_response_not_found`; start a new conversation with full context. Losing the last lane leaves the downstream connection open for another idle period (5 min).

### GPT-6.3 Astra native input on Copilot Responses

`POST /v1/responses` (also `/responses`) sends `gpt-6.3-astra` to GitHub Copilot's own `/responses` using the exact model ID and normal Copilot authentication. There is no Substrate relay or fallback. The Copilot account must list that model and advertise HTTP `/responses`. Audio and video are gated separately: this adapter requires an explicit `capabilities.supports.audio: true` or `video: true` in the provider catalog. `GET /v1/models` exposes the resulting flags for this model only; absence from the catalog means the proxy cannot enable it.

When the corresponding flag is available and the upstream contract is verified, the proxy accepts user message parts `{"type":"input_audio","audio_url":"data:audio/wav;base64,…"}` and `{"type":"input_video","video_url":"data:video/mp4;base64,…"}` and passes them through unchanged. Copilot decides which encoded formats it accepts. The proxy does not fetch URLs, transcode, or convert media into text or frames. Total decoded media is limited to 8 MiB and outgoing media request JSON to 16 MiB (not an HTTP ingress limit). These capabilities are for input only, not audio/video output or translation through Chat Completions, Messages, or Gemini. Do not enable a client attachment option for this route until the provider exposes and accepts it.

### Health Check

```
GET /
```

```json
{
  "status": "ok",
  "service": "CopilotProxyServer",
  "version": "1.0.0"
}
```

---

### Model List

```
GET /v1/models
```

Returns all available Copilot models. Available models depend on your Copilot subscription.

---

### Chat Completions

```
POST /v1/chat/completions
POST /chat/completions
```

Standard Chat Completions endpoint (latest OpenAI spec). Models that Copilot serves on `/chat/completions` (Gemini, GPT-4.x, …) are forwarded as-is. Models that Copilot serves only on `/responses` (GPT-5.x/6.x, Codex, Grok, MAI-1.1) are bridged transparently, so clients keep using the Chat Completions contract for every model.

**Example (non-streaming):**

```bash
curl -X POST http://localhost:6628/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -d '{
    "model": "gpt-4o",
    "messages": [
      {"role": "system", "content": "You are a helpful assistant."},
      {"role": "user", "content": "Hello!"}
    ],
    "max_tokens": 100
  }'
```

**Example (streaming):**

```bash
curl -X POST http://localhost:6628/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -d '{
    "model": "gpt-4o",
    "messages": [{"role": "user", "content": "Hello!"}],
    "stream": true
  }'
```

**Supported parameters:** `model`, `messages` (`system`/`developer`/`user`/`assistant`/`tool`; text, `image_url`, `file` parts), `temperature`, `top_p`, `max_tokens`, `max_completion_tokens`, `stop`, `stream`, `stream_options.include_usage`, `tools` (`function` and `custom`), `tool_choice` (incl. named and `allowed_tools`), `parallel_tool_calls`, `response_format` (`text`/`json_object`/`json_schema`), `reasoning_effort` (`none` … `max`), `verbosity`, `logprobs`, `top_logprobs`, `prompt_cache_key`, `prompt_cache_options`, `prompt_cache_retention`, `safety_identifier`, `metadata`, `user`, `seed`, `n`, `frequency_penalty`, `presence_penalty`

#### Responses-only models (GPT-5.x/6.x, Codex, Grok, MAI-1.1)

These are bridged to Copilot's `/responses` endpoint and back:

- **Tool calling** — function and custom (grammar) tools, parallel calls, tool results, and `finish_reason: "tool_calls"`, streamed with the standard `index`/`id`/`arguments` deltas.
- **Reasoning** — the reasoning summary is returned as `reasoning_text`. The reasoning state is returned as `reasoning_opaque` (Copilot's Chat Completions extension, the same fields Gemini uses). Echo `reasoning_opaque` back on the assistant message so the model keeps its reasoning across tool-calling turns. Values from other models are ignored, so switching models mid-conversation is safe.
- **Finish reasons and usage** — truncation returns `finish_reason: "length"` and content filtering returns `"content_filter"`. Usage includes `cached_tokens`, `cache_write_tokens` and `reasoning_tokens`. With `stream_options.include_usage`, usage arrives in a final chunk with empty `choices`. Without it, usage is attached to the finish chunk. Streams end with `data: [DONE]`. A stream that fails upstream ends with an `{"error": …}` chunk instead.
- **Rejected with HTTP 400** (the Responses API cannot honour them): `n` > 1, audio input/output, `web_search_options`, `moderation`, and the deprecated `functions`/`function_call`.
- **Ignored** (no Responses equivalent; best-effort hints): `stop`, `seed`, `logit_bias`, `frequency_penalty`, `presence_penalty`, `prediction`, `service_tier`, `store`.

---

### Messages

```
POST /v1/messages
```

Messages-style endpoint. Requests are automatically translated to the Copilot wire format and responses are translated back.

**Example (non-streaming):**

```bash
curl -X POST http://localhost:6628/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-sonnet-4-20250514",
    "max_tokens": 100,
    "messages": [
      {"role": "user", "content": "Hello!"}
    ]
  }'
```

**Example (streaming):**

```bash
curl -X POST http://localhost:6628/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{
    "model": "claude-sonnet-4-20250514",
    "max_tokens": 200,
    "stream": true,
    "messages": [
      {"role": "user", "content": "Explain quicksort briefly."}
    ]
  }'
```

**Supported parameters:** `model`, `messages`, `max_tokens`, `system`, `temperature`, `top_p`, `top_k`, `stream`, `stop_sequences`, `tools`, `tool_choice`, `thinking`, `metadata`

**Supported content types:** Text, Image (base64), Tool Use, Tool Result, Thinking blocks

---

### Token Counting (Messages)

```
POST /v1/messages/count_tokens
```

Estimate the token count for a Messages-style request.

---

### Gemini-style generateContent

```
POST /v1/models/{model}:generateContent
```

Gemini-style content generation endpoint (non-streaming). Use the stable `/v1` API for new integrations; `/v1beta` remains available for all three Gemini methods as a compatibility alias. Use a model available to your Copilot account (see `GET /v1/models`). The proxy translates these requests to Copilot Chat Completions; it does not forward to Google's Gemini API. Function declarations support `parametersJsonSchema` and legacy `parameters` (use one or the other). Google-only features (such as Search grounding and Files/Live APIs) are not supported.

**Example:**

```bash
curl -X POST http://localhost:6628/v1/models/gemini-4-carbon:generateContent \
  -H "Content-Type: application/json" \
  -H "x-goog-api-key: YOUR_API_KEY" \
  -d '{
    "contents": [
      {
        "role": "user",
        "parts": [{"text": "Hello!"}]
      }
    ],
    "generationConfig": {
      "maxOutputTokens": 100,
      "temperature": 0.7
    }
  }'
```

**Translated parameters:** `contents`, `systemInstruction`, `generationConfig` (`temperature`, `topP`, `maxOutputTokens`, `stopSequences`, `candidateCount`), function declarations, and basic function calling modes. For Gemini 4 and Gemini 3.8 Flash, `generationConfig.thinkingConfig.thinkingLevel` maps to Copilot `reasoning_effort` (including `XHIGH` for Neon and Hydrogen). Availability depends on your Copilot account. Thinking budgets and thought summaries are not translated. The upstream model may limit some of these parameters.

**Images in function results:** `functionResponse.parts[].inlineData` can carry canonical base64 PNG, JPEG, GIF, or WebP images. The proxy preserves `functionResponse.response` as the tool result and sends structurally checked attachments as user image input after the tool results. Each candidate is limited to 10 MiB of decoded bytes, with a 32 MiB validation budget per request (length-eligible candidates are charged even when invalid). The proxy checks container framing and required image structures, but does not decompress images or verify pixel data. Invalid and over-budget attachments and `fileData` references are ignored; the proxy does not fetch images. Image support depends on the upstream model. The local `countTokens` estimate adds 256 tokens per translated image, regardless of its base64 length; it does not predict upstream image billing.

**Google Gen AI JavaScript SDK (`@google/genai`):**

```js
import { GoogleGenAI } from "@google/genai";

const client = new GoogleGenAI({
  apiKey: process.env.PROXY_API_KEY, // Your proxy's API_KEY, not a Google key.
  apiVersion: "v1",
  httpOptions: { baseUrl: "http://localhost:6628" },
});
const result = await client.models.generateContent({
  model: "gemini-4-carbon",
  contents: "Hello!",
});
console.log(result.text);
```

Set `baseUrl` to the proxy URL without appending `/v1`. SDK versions that already default to stable `v1` can omit `apiVersion`. For model discovery, `GET /v1/models` returns the OpenAI-style catalog; the Gemini model-list API is not implemented.

---

### Gemini-style streamGenerateContent

```
POST /v1/models/{model}:streamGenerateContent?alt=sse
```

Streaming version of generateContent, returns SSE format.

---

### Gemini-style countTokens

```
POST /v1/models/{model}:countTokens
```

Estimate token count locally for a Gemini-style request. This is not Google’s tokenizer result.

---

### Dashboard

```
GET /dashboard
```

Analytics dashboard with the same design and metrics as llm-proxy. Sign in with `DASHBOARD_USER` / `DASHBOARD_PASS`; the session lasts 30 days.

Features:
- Requests, success rate, latency (P50/P95/P99/average), time to first token, output speed, and tokens, with per-model comparison, trends, and a sortable table
- Outcomes (completed, HTTP errors, timeouts, stream errors, incomplete streams, cancellations, rejected requests) and endpoints
- Token usage and input cache hit rate
- Peak input tokens per clock minute for the range and each model, using when usage was logged (request completion) and including cached input
- Estimated Copilot token cost in US dollars and credits, with separate uncached input, output, cache read and cache write charges, plus spend ranking and per-model cost and token details
- 1H to 30D or a custom range up to 31 days, model filter, bucket size, live refresh, light/dark theme

`GET /dashboard/api/metrics?from=<ms>&to=<ms>[&model=<id>][&step=<ms>]` returns the llm-proxy report shape plus `pricing`, separate `cost` (Copilot Credits / USD) and `deepseek_cost` (CNY) on `summary`/`models`/`trend`, `input_tpm_peak` on `summary`/`models`, and per-model provider and rate metadata. Reports are built on a worker thread, so large ranges do not stall proxied requests.

Cost estimates apply the current rate cards to recorded usage from successful generations, including historical rows. Copilot's configured rate card (`src/lib/pricing.ts`) uses **100 credits per USD** and prices uncached input, output, cache reads and cache writes separately. Direct DeepSeek generations use the [published CNY tariff](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) for `deepseek-flash` (including `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp`) and `deepseek-v4-pro`. Input is charged once at the cache-hit or cache-miss rate; there is no separate cache-write fee. Output already includes reasoning tokens. USD and CNY are never converted or added together.

For DeepSeek, the proxy estimates its request start time from the second-resolution completion timestamp and recorded duration. Peak hours are **09:00–12:00 and 14:00–18:00 Beijing time**, Monday–Friday, excluding public holidays. The report window and buckets still use request completion time. China holiday calendars for **2026 and 2027** are bundled; a possibly peak request outside a covered calendar is reported as an unknown tariff period instead of guessed. Historical DeepSeek passthrough rows did not capture token usage and cannot be backfilled by the Dashboard.

Failed and unverified generations and local token counts are excluded. Missing or invalid usage and unknown rates are counted separately; a total with no priced requests is `null`, not zero. DeepSeek responses are forwarded unchanged; the proxy leaves usage unknown if the provider omits it or the response cannot be inspected (for example, unsupported compression or a JSON body over 2 MiB). An oversized SSE frame may make the outcome unverified if no terminal event can be read. These are token estimates, not provider invoices, and do not include other fees, allowances or adjustments.

Only metadata is stored, never prompts or responses. An explicit Copilot `content_filter` stop is recorded as **Content filtered** even if the HTTP status was `200`. The proxy keeps any reported usage, but the result is not a successful generation. The original response and retry behavior are unchanged. Historical outcomes are not reclassified. Rows from before outcome tracking count as completed. Output speed excludes reasoning tokens and needs rows that record them, so it has no history from earlier versions.

## Integration Examples

### Claude Code

```bash
export ANTHROPIC_BASE_URL=http://localhost:6628
export ANTHROPIC_AUTH_TOKEN=YOUR_API_KEY
export ANTHROPIC_MODEL=claude-sonnet-4-20250514
```

### Chat Completions SDK (Python)

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:6628/v1",
    api_key="YOUR_API_KEY",
)

response = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(response.choices[0].message.content)
```

### Chat Completions SDK (Node.js)

```typescript
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://localhost:6628/v1",
  apiKey: "YOUR_API_KEY",
});

const response = await client.chat.completions.create({
  model: "gpt-4o",
  messages: [{ role: "user", content: "Hello!" }],
});
console.log(response.choices[0].message.content);
```

### Messages SDK (Python)

```python
import anthropic

client = anthropic.Anthropic(
    base_url="http://localhost:6628",
    api_key="YOUR_API_KEY",
)

message = client.messages.create(
    model="claude-sonnet-4-20250514",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello!"}],
)
print(message.content[0].text)
```

### Gemini-style (curl)

```bash
curl -X POST http://localhost:6628/v1/models/gemini-4-carbon:generateContent \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -d '{
    "contents": [{"role": "user", "parts": [{"text": "Hello!"}]}]
  }'
```

## Available Models

Models are passed directly to the Copilot backend. Use `GET /v1/models` to see all available models for your subscription. The available models depend on your GitHub Copilot plan.

## Architecture

```
Client Request (Chat Completions / Messages / Gemini-style format)
    │
    ▼
CopilotProxyServer (Hono, port 6628)
    │  ← API Key authentication
    │  ← Rate limiting
    │  ← Usage logging (SQLite)
    │
    ├── Chat Completions format  → Forward directly
    ├── Messages format          → Translate → Response back to Messages format
    └── Gemini-style format      → Translate → Response back to Gemini-style format
    │
    ▼
GitHub Copilot API
```

## Token Lifecycle

1. **GitHub OAuth Token** (`ghu_...`) — Obtained via Device Flow. Long-lived, valid until manually revoked.
2. **Copilot Internal Token** — Short-lived, automatically refreshed by the server based on the `refresh_in` field.

No manual token management is needed after initial setup.

## License

MIT
