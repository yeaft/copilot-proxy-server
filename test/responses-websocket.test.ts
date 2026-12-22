import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter, on, once } from "node:events";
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
const muxAuth = { ...auth, "X-Yeaft-Responses-Mux": "1" };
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
  state.rateLimitWait = undefined;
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
  const upstreams: WebSocket[] = [];
  const clients: WebSocket[] = [];
  const server = createProxyServer(tls ? cert : undefined, tls ? key : undefined, (url, opts) => {
    dials.push(url);
    const upstream = new WebSocket(`${scheme}://127.0.0.1:${(remote.address() as AddressInfo).port}/responses`, { ...opts, ca });
    upstreams.push(upstream);
    return upstream;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const terminate = (ws: WebSocket) => new Promise<void>(resolve => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      // A pending handshake can emit an error before completing the close.
      ws.on("error", () => {});
      ws.once("close", resolve);
      ws.terminate();
    });
    await Promise.all(clients.map(terminate));
    await Promise.all([...upstreams, ...remote.clients].map(terminate));
    await Promise.all([
      new Promise<void>(resolve => server.close(() => resolve())),
      new Promise<void>(resolve => remote.close(() => resolve())),
      https && new Promise<void>(resolve => https.close(() => resolve())),
    ]);
  });
  function connect(path = "/v1/responses", headers: Record<string, string> = auth) {
    const client = new WebSocket(`${scheme}://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers, ca });
    clients.push(client);
    return client;
  }
  async function connectMux() {
    const client = connect("/v1/responses", muxAuth);
    const opened = once(client, "open");
    const [upgrade] = await once(client, "upgrade");
    assert.equal(upgrade.statusCode, 101);
    assert.equal(upgrade.headers["x-yeaft-responses-mux"], "1");
    await opened;
    return client;
  }
  return { connect, connectMux, remote, dials, upstreams };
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

const namedCreate = (stream_id: string, fields: Record<string, unknown> = {}) => ({ ...create, stream_id, ...fields });
const send = (ws: WebSocket, payload: unknown) => ws.send(JSON.stringify(payload));
const nextFrame = async (ws: WebSocket) => JSON.parse((await once(ws, "message"))[0].toString());
function relayEvent(upstream: WebSocket, client: WebSocket, payload: unknown) {
  const next = nextFrame(client);
  send(upstream, payload);
  return next;
}

function upstreamTurns(remote: WebSocketServer) {
  const events = new EventEmitter();
  const queue = on(events, "turn");
  remote.on("connection", (ws, req) => {
    assert.equal(req.headers["x-yeaft-responses-mux"], undefined);
    ws.on("message", data => {
      const frame = JSON.parse(data.toString());
      assert.equal("stream_id" in frame, false);
      events.emit("turn", { ws, frame });
    });
  });
  return async () => (await queue.next()).value![0] as { ws: WebSocket; frame: typeof create & { previous_response_id?: string } };
}

test("mux negotiation is exact; malformed, binary, mixed-default and unsupported frames fail closed", options, async (t) => {
  const { connect, connectMux, dials } = await setup(t);
  for (const header of [{}, { "X-Yeaft-Responses-Mux": "0" }, { "X-Yeaft-Responses-Mux": "1, 1" }]) {
    const client = connect("/v1/responses", { ...header, ...auth } as Record<string, string>);
    const [upgrade] = await once(client, "upgrade");
    assert.equal(upgrade.headers["x-yeaft-responses-mux"], undefined);
    client.close();
  }
  for (const frame of [JSON.stringify(create), JSON.stringify(namedCreate("é")), JSON.stringify(namedCreate("a\n")),
    JSON.stringify(namedCreate("a".repeat(65))), JSON.stringify(namedCreate("good", { type: "stream.unknown" })),
    "{", Buffer.from(JSON.stringify(namedCreate("binary")))]) {
    const client = await connectMux();
    const closed = once(client, "close");
    client.send(frame);
    assert.equal((await closed)[0], 1008);
  }
  assert.equal(dials.length, 0);
});

test("mux interleaves independent upstreams, strips spoofed tags, isolates model/continuation and meters each turn", options, async (t) => {
  const { connectMux, remote, dials } = await setup(t);
  const upstreamTurn = upstreamTurns(remote);
  const client = await connectMux();
  send(client, namedCreate("alpha", { input: "A" }));
  send(client, namedCreate("beta", { input: "B", model: "other" }));
  const peers = [await upstreamTurn(), await upstreamTurn()];
  const a = peers.find(p => p.frame.input === "A")!;
  const b = peers.find(p => p.frame.input === "B")!;
  assert.notEqual(a.ws, b.ws);
  const delta = { type: "response.output_text.delta", delta: "partial" };
  assert.deepEqual(await relayEvent(b.ws, client, { ...delta, stream_id: "alpha" }), { ...delta, stream_id: "beta" });
  assert.deepEqual(await relayEvent(a.ws, client, { ...delta, stream_id: "fake", headers: {}, copilot_quota_snapshots: {} }), { ...delta, stream_id: "alpha" });
  const bDone = { ...completed, response: { id: "beta-result", usage: { input_tokens: 17, output_tokens: 5 } } };
  assert.deepEqual(await relayEvent(b.ws, client, bDone), { ...bDone, stream_id: "beta" });
  assert.deepEqual(await relayEvent(a.ws, client, completed), { ...completed, stream_id: "alpha" });

  const stale = await turn(client, namedCreate("alpha", { previous_response_id: "beta-result" }));
  assert.deepEqual([stale.stream_id, stale.status, stale.error.code], ["alpha", 400, "previous_response_not_found"]);
  const wrongModel = await turn(client, namedCreate("beta"));
  assert.deepEqual([wrongModel.stream_id, wrongModel.status, wrongModel.error.code], ["beta", 400, "new_connection_required_for_model_change"]);
  send(client, namedCreate("alpha", { previous_response_id: "resp1", input: "next" }));
  const next = await upstreamTurn();
  assert.equal(next.ws, a.ws);
  assert.equal(next.frame.previous_response_id, "resp1");
  const upstreamError = { type: "error", status: 400, error: { code: "upstream_rejection" } };
  assert.deepEqual(await relayEvent(a.ws, client, { ...upstreamError, stream_id: "beta" }), { ...upstreamError, stream_id: "alpha" });
  assert.equal(dials.length, 2);
  const rows = getDb().prepare("SELECT model, prompt_tokens, completion_tokens FROM usage_logs WHERE outcome = 'ok' ORDER BY prompt_tokens").all();
  assert.deepEqual(rows.map(row => Object.values(row)), [["ws-model", 7, 3], ["other", 17, 5]]);
});

test("mux cancel and duplicate only abort the addressed lane; reusing a released tag is safe", options, async (t) => {
  const { connectMux, remote, upstreams } = await setup(t);
  const upstreamTurn = upstreamTurns(remote);
  const client = await connectMux();
  send(client, namedCreate("A"));
  const { ws: a } = await upstreamTurn();
  const aClosed = once(a, "close");
  send(client, namedCreate("B"));
  const { ws: b } = await upstreamTurn();
  send(client, { type: "stream.close", stream_id: "A" });
  send(client, { type: "stream.close", stream_id: "unknown" });
  // Reuse the tag immediately, without waiting for close callbacks from its last socket.
  send(client, namedCreate("A", { model: "other" }));
  const { ws: replacement } = await upstreamTurn();
  assert.notEqual(replacement, a);
  await aClosed;
  assert.deepEqual(await relayEvent(replacement, client, completed), { ...completed, stream_id: "A" });
  send(client, namedCreate("A", { model: "other", previous_response_id: "resp1" }));
  assert.equal((await upstreamTurn()).ws, replacement);
  const replacementClosed = once(replacement, "close");
  const duplicate = await turn(client, namedCreate("A", { model: "other" }));
  assert.deepEqual([duplicate.stream_id, duplicate.status, duplicate.error.code], ["A", 400, "stream_already_active"]);
  await replacementClosed;
  assert.equal(upstreams.length, 3);
  const delta = { type: "response.output_text.delta", delta: "still active" };
  assert.deepEqual(await relayEvent(b, client, delta), { ...delta, stream_id: "B" });
  send(client, namedCreate("C"));
  const { ws: c } = await upstreamTurn();
  const bClosed = once(b, "close");
  const cClosed = once(c, "close");
  client.close();
  await Promise.all([bClosed, cClosed]);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS count FROM usage_logs WHERE outcome = 'cancelled'").get()?.count, 3);
});

test("mux bounds retained lanes to 16 and frees capacity on explicit or remote close", options, async (t) => {
  const { connectMux, remote, upstreams } = await setup(t);
  const peers: WebSocket[] = [];
  remote.on("connection", ws => {
    peers.push(ws);
    ws.on("message", () => send(ws, completed));
  });
  const client = await connectMux();
  assert.equal((await turn(client, namedCreate("invalid", { model: "http" }))).error.code, "websocket_model_not_supported");
  for (let i = 0; i < 16; i++) assert.equal((await turn(client, namedCreate(`lane-${i}`))).stream_id, `lane-${i}`);
  const maxLengthId = "x".repeat(64);
  const excess = await turn(client, namedCreate(maxLengthId));
  assert.deepEqual([excess.stream_id, excess.status, excess.error.code], [maxLengthId, 429, "stream_limit_exceeded"]);
  assert.equal(upstreams.length, 16);
  send(client, { type: "stream.close", stream_id: "lane-0" });
  assert.equal((await turn(client, namedCreate(maxLengthId))).type, "response.completed");
  const closed = once(upstreams[1], "close");
  peers[1].close();
  await closed;
  const stale = await turn(client, namedCreate("lane-1", { previous_response_id: "resp1" }));
  assert.deepEqual([stale.stream_id, stale.status, stale.error.code], ["lane-1", 400, "previous_response_not_found"]);
  assert.equal((await turn(client, namedCreate("lane-1"))).type, "response.completed");
  assert.equal(upstreams.length, 18);
});

test("mux remote disconnect and invalid upstream frames fail only their lane without replay", options, async (t) => {
  const { connectMux, remote, upstreams } = await setup(t);
  const upstreamTurn = upstreamTurns(remote);
  const client = await connectMux();
  send(client, namedCreate("A"));
  const { ws: a } = await upstreamTurn();
  send(client, namedCreate("B"));
  const { ws: b } = await upstreamTurn();
  const delta = { type: "response.output_text.delta", delta: "partial" };
  assert.equal((await relayEvent(a, client, delta)).stream_id, "A");
  const pending = nextFrame(client);
  a.close();
  const error = await pending;
  assert.deepEqual([error.stream_id, error.status, error.error.code], ["A", 502, "copilot_websocket_failed"]);
  assert.equal(upstreams.length, 2);
  send(client, namedCreate("A"));
  const { ws: replacement } = await upstreamTurn();
  const invalidFrame = nextFrame(client);
  replacement.send(Buffer.from("binary"));
  const invalid = await invalidFrame;
  assert.deepEqual([invalid.stream_id, invalid.status, invalid.error.code], ["A", 502, "copilot_websocket_failed"]);
  assert.equal((await relayEvent(b, client, completed)).stream_id, "B");
  assert.equal(upstreams.length, 3);
});

test("mux header/body timeouts and idle expiry release only their lane and clear continuation", options, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { connectMux, remote, upstreams } = await setup(t);
  const upstreamTurn = upstreamTurns(remote);
  const client = await connectMux();
  send(client, namedCreate("kept"));
  const { ws: kept } = await upstreamTurn();
  assert.equal((await relayEvent(kept, client, completed)).stream_id, "kept");
  send(client, namedCreate("slow"));
  await upstreamTurn();
  const timeout = nextFrame(client);
  t.mock.timers.tick(120_000);
  const error = await timeout;
  assert.deepEqual([error.stream_id, error.status, error.error.code], ["slow", 504, "upstream_timeout"]);
  send(client, namedCreate("slow"));
  const { ws: hanging } = await upstreamTurn();
  assert.equal((await relayEvent(hanging, client, { type: "response.output_text.delta", delta: "partial" })).stream_id, "slow");
  t.mock.timers.tick(179_999); // The other lane is still within its own idle window.
  send(client, namedCreate("kept", { previous_response_id: "resp1" }));
  assert.equal((await upstreamTurn()).ws, kept);
  assert.equal((await relayEvent(kept, client, completed)).stream_id, "kept");
  const bodyTimeout = nextFrame(client);
  t.mock.timers.tick(900_000 - 179_999);
  const bodyError = await bodyTimeout;
  assert.deepEqual([bodyError.stream_id, bodyError.status, bodyError.error.code], ["slow", 504, "upstream_timeout"]);
  assert.equal(upstreams[0].readyState >= WebSocket.CLOSING, true);
  assert.equal(upstreams.length, 3);

  // All prior lanes are gone; the same downstream remains usable and can retain a new lane.
  send(client, namedCreate("kept"));
  const { ws: renewed } = await upstreamTurn();
  assert.equal((await relayEvent(renewed, client, completed)).stream_id, "kept");
  const idleClose = once(upstreams[3], "close");
  t.mock.timers.tick(300_000);
  await idleClose;
  const stale = await turn(client, namedCreate("kept", { previous_response_id: "resp1" }));
  assert.deepEqual([stale.stream_id, stale.status, stale.error.code], ["kept", 400, "previous_response_not_found"]);
  const socketClosed = once(client, "close");
  t.mock.timers.tick(300_000);
  assert.equal((await socketClosed)[0], 1000);
  assert.equal(upstreams.length, 4);
});

test("mux validates and rate-limits turns and cancels pending rate-limit waits before dialing", options, async (t) => {
  const { connectMux, remote, upstreams } = await setup(t);
  const upstreamTurn = upstreamTurns(remote);
  const client = await connectMux();
  assert.equal((await turn(client, namedCreate("invalid", { store: true }))).error.code, "unsupported_parameter");
  state.rateLimitSeconds = 120;
  state.lastRequestTimestamp = Date.now();
  const limited = await turn(client, namedCreate("limited"));
  assert.deepEqual([limited.stream_id, limited.status, limited.error.code], ["limited", 429, "rate_limit_exceeded"]);
  state.rateLimitWait = true;
  send(client, namedCreate("waiting"));
  send(client, { type: "stream.close", stream_id: "waiting" });
  // Barrier on the same socket: the pending turn has been cancelled before this reply.
  assert.equal((await turn(client, namedCreate("invalid", { store: true }))).stream_id, "invalid");
  assert.equal(upstreams.length, 0);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS count FROM usage_logs WHERE outcome = 'cancelled'").get()?.count, 1);
  state.rateLimitSeconds = undefined;
  send(client, namedCreate("waiting"));
  const { ws } = await upstreamTurn();
  assert.equal((await relayEvent(ws, client, completed)).stream_id, "waiting");
});

for (const mux of [false, true]) {
  test(`a closing downstream cannot dispatch a queued continuation (mux=${mux})`, options, async t => {
    const { connect, remote } = await setup(t);
    const received: unknown[] = [];
    remote.on("connection", ws => ws.on("message", data => {
      received.push(JSON.parse(data.toString()));
      if (received.length === 1) send(ws, completed);
    }));
    const client = connect("/responses", mux ? muxAuth : auth);
    await once(client, "open");
    const first = mux ? namedCreate("test") : create;
    assert.equal((await turn(client, first)).response.id, "resp1");
    const [upstream] = remote.clients;
    const closed = once(upstream, "close");
    // Deliver both frames in the same read. ws transitions to CLOSING before
    // the queued admission resumes, but its close callback has not run yet.
    const socket = (client as unknown as { _socket: import("node:net").Socket })._socket;
    socket.cork();
    send(client, { ...first, input: "next", previous_response_id: "resp1" });
    client.close();
    socket.uncork();
    await closed;
    assert.equal(received.length, 1);
  });
}
