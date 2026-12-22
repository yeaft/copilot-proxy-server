import { readFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { STATUS_CODES, type IncomingMessage } from "node:http";
import { createAdaptorServer } from "@hono/node-server";
import { WebSocketServer } from "ws";
import { validApiKey } from "./auth/api-key.js";
import { state } from "./lib/state.js";
import { app } from "./server.js";
import { MEDIA_JSON_MAX_BYTES } from "./services/copilot-responses-media.js";
import { relayResponses, responsesMuxHeader, type Dial } from "./routes/responses/websocket.js";

const requestsMux = (req: IncomingMessage) => req.headers[responsesMuxHeader.toLowerCase()] === "1";

/** HTTP and WebSocket upgrades share one listener and the same optional API key. */
export function createProxyServer(certFile?: string, keyFile?: string, dial?: Dial) {
  if (!!certFile !== !!keyFile) throw new Error("Set both TLS_CERT_FILE and TLS_KEY_FILE.");
  const server = certFile && keyFile
    ? createAdaptorServer({ fetch: app.fetch, createServer: createHttpsServer,
        serverOptions: { cert: readFileSync(certFile), key: readFileSync(keyFile) } })
    : createAdaptorServer({ fetch: app.fetch });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MEDIA_JSON_MAX_BYTES, perMessageDeflate: false });
  wss.on("headers", (headers, req) => {
    if (requestsMux(req)) headers.push(`${responsesMuxHeader}: 1`);
  });
  // Upgrades bypass Hono middleware. Never authorize by query string or forward client headers.
  server.on("upgrade", (req, socket, head) => {
    const reject = (status: number) => {
      socket.on("error", () => socket.destroy());
      socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
    };
    if (!/^\/(?:v1\/)?responses\/?(?:\?|$)/.test(req.url ?? "")) return reject(404);
    if (req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket") return reject(400);
    const auth = req.headers.authorization;
    const key = auth?.startsWith("Bearer ") ? auth.slice(7) : req.headers["x-api-key"];
    if (state.apiKey) {
      if (!key) return reject(401);
      if (typeof key !== "string" || !validApiKey(key, state.apiKey)) return reject(403);
    } else if (req.headers.origin !== undefined) {
      return reject(403); // No unauthenticated cross-origin browser connections to local proxies.
    }
    const ip = req.headers["x-forwarded-for"] ?? req.headers["x-real-ip"] ?? socket.remoteAddress;
    wss.handleUpgrade(req, socket, head, (client) => {
      relayResponses(client, String(ip ?? "unknown").split(",")[0].trim(), dial, requestsMux(req));
    });
  });
  server.once("close", () => wss.close());
  return server;
}
