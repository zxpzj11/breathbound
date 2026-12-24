'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jpeg = require('jpeg-js');
const { Session } = require('../lib/session');
const { createAgent, resolveRelayUrl } = require('../agent');
const { buildSmallWorker, buildNoDoWorker, syntaxCheck, MAX_WORKER_BYTES } = require('../build-worker');
const { channelNameForToken } = require('../site/breathbound.src.js');
const { channelNameForToken: agentChannelName } = require('../agent-supabase');

// ---------- Mock Cloudflare runtime ----------
class MockSocket {
  constructor() {
    this.handlers = {};
    this.sent = [];
    this.accepted = false;
    this.closedWith = null;
    this.binaryType = 'blob';
  }
  accept() { this.accepted = true; }
  addEventListener(event, cb) { (this.handlers[event] ||= []).push(cb); }
  send(data) { this.sent.push(data); }
  close(code, reason) { this.closedWith = { code, reason }; this.emit('close', {}); }
  emit(event, arg) { for (const cb of this.handlers[event] || []) cb(arg); }
  jsonSent() {
    return this.sent.filter((d) => typeof d === 'string').map((d) => JSON.parse(d));
  }
}

let lastPair = null;
global.WebSocketPair = class {
  constructor() {
    this[0] = new MockSocket();
    this[1] = new MockSocket();
    lastPair = this;
  }
};
const RealResponse = global.Response;
class MockResponse {
  constructor(body, init = {}) {
    this.body = body;
    this.status = init.status || 200;
    this.webSocket = init.webSocket;
    this.headers = init.headers;
  }
  static json(obj) { return new MockResponse(JSON.stringify(obj), { status: 200 }); }
  async text() { return this.body; }
}

async function loadWorker() {
  // Worker source is ESM with placeholders; materialize a test copy.
  let src = fs.readFileSync(path.join(__dirname, '..', 'worker', 'relay-worker.js'), 'utf8');
  src = src.split('__ACCESS_TOKEN__').join('test-token-123456');
  const tmp = path.join(os.tmpdir(), `relay-worker-test-${process.pid}.mjs`);
  fs.writeFileSync(tmp, src);
  try { return await import(`file://${tmp}`); } finally { fs.unlinkSync(tmp); }
}

function wsRequest(pathname) {
  return {
    url: `https://relay.example${pathname}`,
    headers: { get: (name) => (name.toLowerCase() === 'upgrade' ? 'websocket' : null) },
  };
}

test('RelayRoom forwards binary client->agent and text both ways, ping/pong local', async () => {
  const { RelayRoom } = await loadWorker();
  global.Response = MockResponse;
  try {
    const room = new RelayRoom({}, {});
    const agentRes = await room.fetch(wsRequest('/agent?token=x'));
    const agentSock = lastPair[1];
    assert.equal(agentRes.status, 101);
    assert.equal(agentSock.accepted, true);
    assert.equal(agentSock.binaryType, 'arraybuffer');
    assert.deepEqual(agentSock.jsonSent()[0],
      { type: 'relay', event: 'connected', role: 'agent', peerOnline: false });

    await room.fetch(wsRequest('/client?token=x'));
    const clientSock = lastPair[1];
    assert.equal(clientSock.jsonSent()[0].peerOnline, true);
    assert.ok(agentSock.jsonSent().some((m) => m.event === 'client-connected'));

    // Binary frame client -> agent, verbatim ArrayBuffer.
    const frame = new Uint8Array([0xff, 0xd8, 1, 2, 3]).buffer;
    clientSock.emit('message', { data: frame });
    assert.equal(agentSock.sent.at(-1), frame);

    // Text start client -> agent; metrics agent -> client.
    clientSock.emit('message', { data: JSON.stringify({ type: 'start', apiKey: 'k' }) });
    assert.equal(JSON.parse(agentSock.sent.at(-1)).type, 'start');
    agentSock.emit('message', { data: JSON.stringify({ type: 'metrics', rate: 8 }) });
    assert.equal(JSON.parse(clientSock.sent.at(-1)).rate, 8);

    // Relay ping answered locally, not forwarded.
    const agentCount = agentSock.sent.length;
    clientSock.emit('message', { data: JSON.stringify({ type: 'relay', event: 'ping' }) });
    assert.equal(JSON.parse(clientSock.sent.at(-1)).event, 'pong');
    assert.equal(agentSock.sent.length, agentCount);

    // Client disconnect notifies agent and clears the slot.
    clientSock.emit('close', {});
    assert.equal(room.client, null);
    assert.ok(agentSock.jsonSent().some((m) => m.event === 'client-disconnected'));

    // Start with no agent -> error back to client, frames dropped.
    const room2 = new RelayRoom({}, {});
    await room2.fetch(wsRequest('/client?token=x'));
    const lone = lastPair[1];
    lone.emit('message', { data: JSON.stringify({ type: 'start', apiKey: 'k' }) });
    assert.match(JSON.parse(lone.sent.at(-1)).message, /offline/);
    lone.emit('message', { data: frame }); // must not throw
    clearInterval(room.pingTimer);
    clearInterval(room2.pingTimer);
  } finally { global.Response = RealResponse; }
});

test('RelayRoom replaces previous socket for a role (single client/agent)', async () => {
  const { RelayRoom } = await loadWorker();
  global.Response = MockResponse;
  try {
    const room = new RelayRoom({}, {});
    await room.fetch(wsRequest('/agent?token=x'));
    const agentSock = lastPair[1];
    await room.fetch(wsRequest('/client?token=x'));
    const firstClient = lastPair[1];
    await room.fetch(wsRequest('/client?token=x'));
    const secondClient = lastPair[1];
    assert.equal(room.client, secondClient);
    assert.equal(firstClient.closedWith.code, 1000);
    const events = agentSock.jsonSent().map((m) => m.event).filter(Boolean);
    assert.deepEqual(events.slice(-2), ['client-disconnected', 'client-connected']);
    // Stale close from replaced socket must not clear the new slot.
    firstClient.emit('close', {});
    assert.equal(room.client, secondClient);
    clearInterval(room.pingTimer);
  } finally { global.Response = RealResponse; }
});

test('worker fetch: root text, healthz, token gate 401, upgrade required, DO forward', async () => {
  const worker = (await loadWorker()).default;
  global.Response = MockResponse;
  try {
    const page = await worker.fetch(wsRequest('/'), {});
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Breathbound relay/);
    const health = await worker.fetch(wsRequest('/healthz'), {});
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(await health.text()), { ok: true, relay: true });

    const healthRelay = await worker.fetch(wsRequest('/relay/healthz'), {});
    assert.equal(healthRelay.status, 200);
    assert.deepEqual(JSON.parse(await healthRelay.text()), { ok: true, relay: true });
    assert.equal((await worker.fetch(wsRequest('/relay/client?token=wrong'), { RELAY: {} })).status, 401);

    const bad = await worker.fetch(wsRequest('/client?token=wrong'), { RELAY: {} });
    assert.equal(bad.status, 401);

    const noUpgrade = await worker.fetch(
      { url: 'https://relay.example/client?token=test-token-123456', headers: { get: () => null } },
      { RELAY: {} },
    );
    assert.equal(noUpgrade.status, 426);

    let forwarded = null;
    const env = {
      RELAY: {
        idFromName: (name) => `id:${name}`,
        get: (id) => ({ fetch: async (req) => { forwarded = { id, url: req.url }; return new MockResponse(null, { status: 101 }); } }),
      },
    };
    const ok = await worker.fetch(wsRequest('/agent?token=test-token-123456'), env);
    assert.equal(ok.status, 101);
    assert.equal(forwarded.id, 'id:breathbound-relay');
    assert.match(forwarded.url, /\/agent\?/);

    const okRelay = await worker.fetch(wsRequest('/relay/agent?token=test-token-123456'), env);
    assert.equal(okRelay.status, 101);
    assert.match(forwarded.url, /\/relay\/agent\?/);

    const missing = await worker.fetch(wsRequest('/agent?token=test-token-123456'), {});
    assert.equal(missing.status, 500);
  } finally { global.Response = RealResponse; }
});

// ---------- Agent against a local mock relay ----------
function syntheticJpeg() {
  const width = 64, height = 48;
  const data = Buffer.alloc(width * height * 4, 200);
  return jpeg.encode({ data, width, height }, 70).data;
}

class FakeSdk {
  constructor() { this.handlers = {}; this.frames = 0; this.destroyed = false; }
  on(event, cb) { this.handlers[event] = cb; return this; }
  useCustomInput() { return this; }
  start() {}
  sendFrame() {
    this.frames++;
    // Emit metrics like the real SDK would after frames arrive.
    this.handlers.metrics(Buffer.from(JSON.stringify({
      breathing: { rate: [{ value: 8.5, stable: true, confidence: 90 }] },
      cardio: { pulseRate: [{ value: 71, stable: true }] },
      face: { blinking: [] },
    })));
    return true;
  }
  stop() {}
  async destroy() { this.destroyed = true; }
}

test('agent: connects with token, runs session, metrics back, cleanup, reconnects', async () => {
  const http = require('http');
  const { WebSocketServer } = require('ws');
  const httpServer = http.createServer();
  const wss = new WebSocketServer({ server: httpServer });
  const connections = [];
  wss.on('connection', (ws, req) => {
    connections.push({ ws, url: req.url, received: [] });
    ws.on('message', (data, isBinary) => {
      connections.at(-1).received.push({ data, isBinary });
    });
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const port = httpServer.address().port;

  const created = [];
  const agent = createAgent({
    url: `ws://127.0.0.1:${port}`,
    token: 'test-token-123456',
    proxy: '',
    log: () => {},
    reconnectBaseMs: 50,
    reconnectMaxMs: 200,
    heartbeatMs: 10000,
    sessionFactory: (send) => new Session({
      createSdk: () => { const s = new FakeSdk(); created.push(s); return s; },
      decodeMetrics: (buf) => JSON.parse(buf.toString()),
      constants: { breathingMetrics: [0, 1, 2], PULSE_RATE: 15, BLINKING: 12, PIXEL_FORMAT_RGBA: 2 },
      send,
      log: () => {},
      maxFps: 1000,
    }),
  });
  agent.start();
  const waitFor = async (fn, label) => {
    for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)); }
    throw new Error(`timeout waiting for ${label}`);
  };
  try {
    await waitFor(() => connections.length === 1, 'agent connect');
    assert.match(connections[0].url, /^\/agent\?token=test-token-123456$/);
    const relay = connections[0].ws;
    relay.send(JSON.stringify({ type: 'relay', event: 'connected', role: 'agent', peerOnline: true }));
    relay.send(JSON.stringify({ type: 'start', apiKey: 'test-key-123456' }));
    await waitFor(
      () => connections[0].received.some((m) => !m.isBinary && JSON.parse(m.data).type === 'started'),
      'started message',
    );
    relay.send(syntheticJpeg());
    await waitFor(
      () => connections[0].received.some((m) => !m.isBinary && JSON.parse(m.data).type === 'metrics'),
      'metrics message',
    );
    const metrics = connections[0].received
      .filter((m) => !m.isBinary).map((m) => JSON.parse(m.data)).find((m) => m.type === 'metrics');
    assert.equal(metrics.rate, 8.5);
    assert.equal(metrics.pulse, 71);
    assert.equal(created[0].frames, 1);

    // Browser disconnect -> session destroyed, key forgotten.
    relay.send(JSON.stringify({ type: 'relay', event: 'client-disconnected' }));
    await waitFor(() => created[0].destroyed, 'session cleanup');

    // Relay drops the agent -> agent reconnects on its own.
    relay.terminate();
    await waitFor(() => connections.length === 2, 'agent reconnect');
    assert.equal(agent.connected, true);
  } finally {
    await agent.stop();
    wss.close();
    httpServer.close();
  }
});

test('resolveRelayUrl normalizes base URL and appends token', () => {
  assert.equal(
    resolveRelayUrl('https://breathbound-relay.example.workers.dev', 'tok123456'),
    'wss://breathbound-relay.example.workers.dev/agent?token=tok123456',
  );
  assert.equal(
    resolveRelayUrl('wss://x.workers.dev/agent?token=already', ''),
    'wss://x.workers.dev/agent?token=already',
  );
  assert.throws(() => resolveRelayUrl('', 'tok'), /RELAY_URL/);
});

test('buildSmallWorker injects token, syntax OK, under 8KB, no assets', () => {
  const code = buildSmallWorker('test-token-123456');
  assert.ok(code.includes('test-token-123456'));
  assert.ok(!/__[A-Z_]+__/.test(code));
  assert.ok(!code.includes('CLIENT_HTML') && !code.includes('BreathboundGame'));
  assert.ok(Buffer.byteLength(code) < MAX_WORKER_BYTES,
    `small worker ${Buffer.byteLength(code)} bytes`);
  syntaxCheck(code);
});

test('client and agent agree on Supabase channel name from token', () => {
  assert.equal(channelNameForToken(' tok123 '), 'breathbound-tok123');
  assert.equal(agentChannelName(' tok123 '), 'breathbound-tok123');
});

// ---------- No-Durable-Object worker (isolate-global slots) ----------
let nodoLoadSeq = 0;
async function loadNoDoWorker() {
  // Unique tmp path per load so module globals start fresh (new isolate).
  let src = fs.readFileSync(path.join(__dirname, '..', 'worker', 'relay-worker-nodo.js'), 'utf8');
  src = src.split('__ACCESS_TOKEN__').join('test-token-123456');
  const tmp = path.join(os.tmpdir(), `relay-worker-nodo-test-${process.pid}-${nodoLoadSeq++}.mjs`);
  fs.writeFileSync(tmp, src);
  try { return await import(`file://${tmp}`); } finally { fs.unlinkSync(tmp); }
}

test('no-DO worker fetch: root, healthz, token gate, upgrade, 404, no env needed', async () => {
  const worker = (await loadNoDoWorker()).default;
  global.Response = MockResponse;
  try {
    const page = await worker.fetch(wsRequest('/'));
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Breathbound relay/);
    const health = await worker.fetch(wsRequest('/healthz'));
    assert.deepEqual(JSON.parse(await health.text()), { ok: true, relay: true });
    assert.equal((await worker.fetch(wsRequest('/client?token=wrong'))).status, 401);
    assert.equal((await worker.fetch(wsRequest('/agent'))).status, 401);
    const noUpgrade = await worker.fetch({
      url: 'https://relay.example/client?token=test-token-123456',
      headers: { get: () => null },
    });
    assert.equal(noUpgrade.status, 426);
    assert.equal((await worker.fetch(wsRequest('/nope'))).status, 404);
    const healthRelay = await worker.fetch(wsRequest('/relay/healthz'));
    assert.deepEqual(JSON.parse(await healthRelay.text()), { ok: true, relay: true });
    assert.equal((await worker.fetch(wsRequest('/relay/client?token=wrong'))).status, 401);
    assert.equal((await worker.fetch(wsRequest('/relay'))).status, 200);
    const ok = await worker.fetch(wsRequest('/relay/agent?token=test-token-123456'));
    assert.equal(ok.status, 101);
    assert.equal(lastPair[1].accepted, true);
    assert.equal(lastPair[1].jsonSent()[0].role, 'agent');
    lastPair[1].emit('close', {}); // clear slot + ping timer
  } finally { global.Response = RealResponse; }
});

test('no-DO worker forwards binary/text, ping local, notify, replace, offline error', async () => {
  const worker = (await loadNoDoWorker()).default;
  global.Response = MockResponse;
  try {
    await worker.fetch(wsRequest('/agent?token=test-token-123456'));
    const agentSock = lastPair[1];
    assert.equal(agentSock.binaryType, 'arraybuffer');
    assert.deepEqual(agentSock.jsonSent()[0],
      { type: 'relay', event: 'connected', role: 'agent', peerOnline: false });

    await worker.fetch(wsRequest('/client?token=test-token-123456'));
    const clientSock = lastPair[1];
    assert.equal(clientSock.jsonSent()[0].peerOnline, true);
    assert.ok(agentSock.jsonSent().some((m) => m.event === 'client-connected'));

    const frame = new Uint8Array([0xff, 0xd8, 9, 8]).buffer;
    clientSock.emit('message', { data: frame });
    assert.equal(agentSock.sent.at(-1), frame);
    clientSock.emit('message', { data: JSON.stringify({ type: 'start', apiKey: 'k' }) });
    assert.equal(JSON.parse(agentSock.sent.at(-1)).type, 'start');
    agentSock.emit('message', { data: JSON.stringify({ type: 'metrics', rate: 7 }) });
    assert.equal(JSON.parse(clientSock.sent.at(-1)).rate, 7);

    const agentCount = agentSock.sent.length;
    clientSock.emit('message', { data: JSON.stringify({ type: 'relay', event: 'ping' }) });
    assert.equal(JSON.parse(clientSock.sent.at(-1)).event, 'pong');
    assert.equal(agentSock.sent.length, agentCount);

    // Replacement: second client closes first, agent sees disconnect+connect.
    await worker.fetch(wsRequest('/client?token=test-token-123456'));
    const secondClient = lastPair[1];
    assert.equal(clientSock.closedWith.code, 1000);
    const events = agentSock.jsonSent().map((m) => m.event).filter(Boolean);
    assert.deepEqual(events.slice(-2), ['client-disconnected', 'client-connected']);
    clientSock.emit('close', {}); // stale close must not clear new slot
    secondClient.emit('message', { data: frame });
    assert.equal(agentSock.sent.at(-1), frame);

    // Agent disconnect notifies client; start then errors offline.
    agentSock.emit('close', {});
    assert.ok(secondClient.jsonSent().some((m) => m.event === 'agent-offline'));
    secondClient.emit('message', { data: JSON.stringify({ type: 'start', apiKey: 'k' }) });
    assert.match(JSON.parse(secondClient.sent.at(-1)).message, /offline/);
    secondClient.emit('message', { data: frame }); // dropped, no throw
    secondClient.emit('close', {});
  } finally { global.Response = RealResponse; }
});

test('buildNoDoWorker injects token, syntax OK, under 8KB, no DO references', () => {
  const code = buildNoDoWorker('test-token-123456');
  assert.ok(code.includes('test-token-123456'));
  assert.ok(!/__[A-Z_]+__/.test(code));
  assert.ok(!code.includes('RelayRoom') && !code.includes('env.RELAY'));
  assert.ok(Buffer.byteLength(code) < MAX_WORKER_BYTES,
    `no-DO worker ${Buffer.byteLength(code)} bytes`);
  syntaxCheck(code);
});
