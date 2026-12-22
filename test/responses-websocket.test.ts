import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { closeDatabase, getDb, initDatabase } from "../src/lib/db.js";
import { state } from "../src/lib/state.js";
import { createProxyServer } from "../src/listener.js";
import { app } from "../src/server.js";
import type { Model } from "../src/types/copilot.js";

const dir = mkdtempSync(join(tmpdir(), "responses-ws-"));
const key = join(dir, "key.pem");
const cert = join(dir, "cert.pem");
const auth = { Authorization: "Bearer proxy-key" };
const create = { type: "response.create", model: "ws-model", input: "first" };
const completed = { type: "response.completed", response: { id: "resp1", usage: { input_tokens: 7, output_tokens: 3 } } };
const options = { timeout: 8000 };

before(async () => {
  await initDatabase(dir);
  state.apiKey = "proxy-key";
  state.copilotToken = "upstream-token";
  state.models = { object: "list", data: [
    { id: create.model, supported_endpoints: ["/responses", "ws:/responses"] },
    { id: "other", supported_endpoints: ["ws:/responses"] },
    { id: "http", supported_endpoints: ["/responses"] },
  ] as Model[] };
});
after(() => { closeDatabase(); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  getDb().exec("DELETE FROM usage_logs");
  state.rateLimitSeconds = undefined;
  state.lastRequestTimestamp = undefined;
});

async function setup(t: TestContext, tls = false) {
  const https = tls ? createServer({ cert: readFileSync(cert), key: readFileSync(key) }) : undefined;
  const remote = new WebSocketServer(https ? { server: https } : { port: 0, host: "127.0.0.1" });
  if (https) https.listen(0, "127.0.0.1");
  await once(remote, "listening");
  const scheme = tls ? "wss" : "ws";
  const ca = tls ? readFileSync(cert) : undefined;
  const dials: string[] = [];
  const clients: WebSocket[] = [];
  const server = createProxyServer(tls ? cert : undefined, tls ? key : undefined, (url, opts) => {
    dials.push(url);
    return new WebSocket(`${scheme}://127.0.0.1:${(remote.address() as AddressInfo).port}/responses`, { ...opts, ca });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const ws of [...clients, ...remote.clients]) ws.terminate();
    server.close();
    remote.close();
    https?.close();
  });
  function connect(path = "/v1/responses", headers: Record<string, string> = auth) {
    const client = new WebSocket(`${scheme}://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers, ca });
    clients.push(client);
    return client;
  }
  return { connect, remote, dials };
}

async function turn(client: WebSocket, payload: unknown) {
  const next = once(client, "message");
  client.send(JSON.stringify(payload));
  return JSON.parse((await next)[0].toString());
}

test("upgrade checks both aliases, API key and route before dialing", options, async (t) => {
  const { connect, dials } = await setup(t);
  await assert.rejects(once(connect("/responses?key=proxy-key", {}), "open"), /401/);
  await assert.rejects(once(connect("/v1/responses", { "x-api-key": "wrong-key" }), "open"), /403/);
  await assert.rejects(once(connect("/v1/responses/not-a-route"), "open"), /404/);
  assert.throws(() => createProxyServer(cert), /both/);
  assert.deepEqual(dials, []);
});

test("WSS on both hops: forward only server credentials, reuse socket, continue with new items, meter each turn", options, async (t) => {
  const gitSsl = "C:/Program Files/Git/usr/bin/openssl.exe";
  const openssl = existsSync(gitSsl) ? gitSsl : "openssl";
  try { execFileSync(openssl, ["version"]); } catch { return t.skip("needs openssl for temporary TLS certificate"); }
  execFileSync(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "pipe" });
  const { connect, remote, dials } = await setup(t, true);
  const received: any[] = [];
  remote.on("connection", (ws, req) => {
    assert.equal(req.headers.authorization, "Bearer upstream-token");
    assert.equal(req.headers["x-api-key"], undefined);
    assert.equal(req.headers.cookie, undefined);
    ws.on("message", (data) => {
      received.push(JSON.parse(data.toString()));
      ws.send(JSON.stringify({ ...completed, headers: { secret: true }, copilot_quota_snapshots: {} }));
    });
  });
  const client = connect("/responses", { "x-api-key": "proxy-key", cookie: "private" });
  await once(client, "open");
  assert.deepEqual(await turn(client, { ...create, initiator: "agent", stream: true }), completed);
  const input = [{ type: "function_call_output", call_id: "call1", output: "new" }];
  const next = { ...create, previous_response_id: "resp1", input };
  assert.deepEqual(await turn(client, next), completed);
  assert.deepEqual(dials, ["wss://api.githubcopilot.com/responses"]);
  assert.deepEqual(received, [{ ...create, store: false, initiator: "user" }, { ...next, store: false, initiator: "agent" }]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const rows = getDb().prepare("SELECT * FROM usage_logs").all();
  assert.deepEqual(rows.map(r => [r.endpoint, r.outcome, r.prompt_tokens, r.completion_tokens]), Array(2).fill(["responses-ws", "ok", 7, 3]));
  const second = connect();
  await once(second, "open");
  assert.equal((await turn(second, next)).error.code, "previous_response_not_found");
  assert.equal((await turn(client, { ...create, model: "other" })).status, 400);
  assert.equal(dials.length, 1);
});

test("catalog, model, media, storage and per-turn rate checks precede generation", options, async (t) => {
  const catalog = await (await app.request("/v1/models", { headers: auth })).json();
  assert.deepEqual(catalog.data[0].supported_endpoints, ["/responses", "ws:/responses"]);
  const { connect, dials } = await setup(t);
  const client = connect();
  await once(client, "open");
  for (const fields of [{ model: "http" }, { model: "deepseek" }, { store: true }, { audio: {} }, { headers: {} }]) {
    assert.equal((await turn(client, { ...create, ...fields })).status, 400);
  }
  state.rateLimitSeconds = 120;
  state.lastRequestTimestamp = Date.now();
  assert.equal((await turn(client, create)).status, 429);
  assert.deepEqual(dials, []);
});

test("partial output and upstream disconnect never replay or become a success", options, async (t) => {
  const { connect, remote, dials } = await setup(t);
  remote.on("connection", ws => ws.once("message", () => {
    ws.send(JSON.stringify({ type: "response.output_text.delta", delta: "partial" }));
    ws.close();
  }));
  const client = connect();
  await once(client, "open");
  const messages: any[] = [];
  client.on("message", data => messages.push(JSON.parse(data.toString())));
  client.send(JSON.stringify(create));
  await once(client, "close");
  assert.deepEqual(messages.map(m => m.type), ["response.output_text.delta", "error"]);
  assert.equal(dials.length, 1);
  assert.equal(getDb().prepare("SELECT outcome FROM usage_logs").get()?.outcome, "upstream_error");
});

test("a concurrent turn closes both sockets instead of mixing response streams", options, async (t) => {
  const { connect, remote, dials } = await setup(t);
  const client = connect();
  await once(client, "open");
  const connected = once(remote, "connection");
  client.send(JSON.stringify(create));
  const [ws] = await connected;
  await once(ws, "message");
  const closed = once(ws, "close");
  client.send(JSON.stringify(create));
  assert.equal((await once(client, "close"))[0], 1008);
  await closed;
  assert.equal(dials.length, 1);
});

test("only a completed turn advances the connection's continuation ID", options, async (t) => {
  const { connect, remote, dials } = await setup(t);
  const events = [completed, { type: "response.incomplete", response: { id: "partial" } },
    { type: "response.failed", response: { id: "failed" } }, { type: "error" },
    { type: "response.completed", response: { id: "resp2" } }];
  remote.on("connection", ws => ws.on("message", () => ws.send(JSON.stringify(events.shift()))));
  const client = connect();
  await once(client, "open");
  assert.deepEqual(await turn(client, create), completed);
  const next = { ...create, input: "next", previous_response_id: "resp1" };
  assert.equal((await turn(client, next)).type, "response.incomplete");
  assert.equal((await turn(client, { ...next, previous_response_id: "partial" })).status, 400);
  assert.equal((await turn(client, next)).type, "response.failed");
  assert.equal((await turn(client, next)).type, "error");
  assert.equal((await turn(client, next)).response.id, "resp2");
  assert.equal((await turn(client, next)).status, 400);
  assert.equal(dials.length, 1);
});
