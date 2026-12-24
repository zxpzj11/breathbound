'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const jpeg = require('jpeg-js');
const {
  decodeJpegFrame, createTimestampSource, pushJpegFrame, summarizeMetrics,
} = require('../lib/frame-pipeline');
const { Session } = require('../lib/session');

function syntheticJpeg(width = 640, height = 480, quality = 70) {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = (i % width) / width * 255;       // R gradient
    data[i * 4 + 1] = Math.floor(i / width) / height * 255; // G gradient
    data[i * 4 + 2] = 128;                          // B
    data[i * 4 + 3] = 255;
  }
  return jpeg.encode({ data, width, height }, quality).data;
}

class FakeSdk {
  constructor(options, behavior = {}) {
    this.options = options;
    this.behavior = behavior;
    this.handlers = {};
    this.frames = [];
    this.stopped = false;
    this.destroyed = false;
    this.customInput = false;
  }
  on(event, cb) { this.handlers[event] = cb; return this; }
  useCustomInput() { this.customInput = true; return this; }
  start() {
    if (this.behavior.failStartWithCode) {
      const err = new Error('fake start failure');
      err.code = this.behavior.failStartWithCode;
      throw err;
    }
  }
  sendFrame(buffer, width, height, stride, pixelFormat, timestampUs) {
    this.frames.push({ length: buffer.length, width, height, stride, pixelFormat, timestampUs });
    return true;
  }
  stop() { this.stopped = true; }
  async destroy() { this.destroyed = true; }
}

const CONSTANTS = {
  breathingMetrics: [0, 1, 2], PULSE_RATE: 15, BLINKING: 12, PIXEL_FORMAT_RGBA: 2,
};

function makeSession(createSdk, sent = []) {
  return new Session({
    createSdk,
    decodeMetrics: (buf) => JSON.parse(buf.toString()),
    constants: CONSTANTS,
    send: (obj) => sent.push(obj),
    log: () => {},
    maxFps: 1000,
  });
}

test('decodeJpegFrame decodes synthetic 640x480 JPEG to RGBA', () => {
  const frame = decodeJpegFrame(syntheticJpeg());
  assert.equal(frame.width, 640);
  assert.equal(frame.height, 480);
  assert.equal(frame.stride, 640 * 4);
  assert.equal(frame.buffer.length, 640 * 480 * 4);
});

test('decodeJpegFrame rejects non-JPEG and oversized frames', () => {
  assert.throws(() => decodeJpegFrame(Buffer.from('not a jpeg')), /not a JPEG/);
  assert.throws(() => decodeJpegFrame(Buffer.alloc(600 * 1024, 0xff)), /too large/);
  assert.throws(() => decodeJpegFrame(Buffer.alloc(0)), /empty/);
});

test('timestamps are strictly increasing even on a stuck clock', () => {
  const ts = createTimestampSource(() => 1000);
  const values = [ts.next(), ts.next(), ts.next()];
  assert.deepEqual(values, [1000, 2000, 3000]);
});

test('pushJpegFrame calls sendFrame with SDK argument shape', () => {
  const sdk = new FakeSdk({});
  const result = pushJpegFrame(sdk, syntheticJpeg(), createTimestampSource(() => 42), 2);
  assert.equal(result.accepted, true);
  assert.equal(sdk.frames.length, 1);
  assert.deepEqual(sdk.frames[0], {
    length: 640 * 480 * 4, width: 640, height: 480,
    stride: 640 * 4, pixelFormat: 2, timestampUs: 42,
  });
});

test('summarizeMetrics extracts rate/pulse/blink last samples', () => {
  const summary = summarizeMetrics({
    breathing: {
      rate: [{ value: 9, stable: true, confidence: 80 }, { value: 8.5, stable: true, confidence: 90 }],
      upperTrace: [{ value: 0.42, stable: true }],
    },
    cardio: { pulseRate: [{ value: 72, stable: true }] },
    face: { blinking: [{ detected: true, stable: true }] },
  });
  assert.equal(summary.rate, 8.5);
  assert.equal(summary.confidence, 90);
  assert.equal(summary.pulse, 72);
  assert.equal(summary.blinkDetected, true);
  assert.equal(summarizeMetrics({}).rate, null);
});

test('session degrades metric set on kMetricNotAuthorized (13)', async () => {
  process.env.FULL_METRICS = '1';
  const created = [];
  const sent = [];
  const session = makeSession((options) => {
    // Fail while BLINKING (12) is requested; succeed without it.
    const fail = options.requestedMetrics.includes(12) ? 13 : null;
    const sdk = new FakeSdk(options, { failStartWithCode: fail });
    created.push(sdk);
    return sdk;
  }, sent);
  const label = session.start('test-key-123456');
  assert.equal(label, 'breathing+pulse');
  assert.equal(created.length, 2);
  assert.equal(created[0].destroyed, true); // failed attempt cleaned up
  assert.deepEqual(created[1].options.requestedMetrics, [0, 1, 2, 15]);
  assert.equal(created[1].options.enableTelemetry, false);
  assert.equal(created[1].customInput, true);
  assert.equal(sent[0].type, 'started');
  assert.equal(sent[0].degraded, true);

  // Frames flow through to the surviving SDK instance.
  assert.equal(session.pushFrame(syntheticJpeg()), true);
  assert.equal(created[1].frames.length, 1);

  // Metrics events are summarized back to the client.
  created[1].handlers.metrics(Buffer.from(JSON.stringify({
    breathing: { rate: [{ value: 8, stable: true, confidence: 70 }] },
    cardio: { pulseRate: [{ value: 70, stable: true }] },
    face: { blinking: [] },
  })));
  const metricsMsg = sent.find((m) => m.type === 'metrics');
  assert.equal(metricsMsg.rate, 8);
  assert.equal(metricsMsg.pulse, 70);

  await session.close();
  assert.equal(created[1].stopped, true);
  assert.equal(created[1].destroyed, true);
  assert.equal(session.apiKey, null);
  assert.equal(session.pushFrame(syntheticJpeg()), false); // closed drops frames
});

test('session aborts on non-authorization start errors and forgets key', () => {
  const sent = [];
  const session = makeSession(
    (options) => new FakeSdk(options, { failStartWithCode: 2 }), sent,
  );
  assert.throws(() => session.start('test-key-123456'), /fake start failure/);
  assert.equal(session.apiKey, null);
  assert.equal(session.running, false);
  assert.equal(sent[0].type, 'error');
  assert.equal(sent[0].code, 2);
});

test('game logic reuse: calm breathing advances progress', () => {
  const G = require('../../breathbound/src/game.js');
  const game = G.createGame();
  G.startGame(game);
  for (let i = 0; i < 40; i++) {
    G.tickGame(game, { rate: 8, pulse: 70, signalOk: true }, 0.25);
  }
  assert.equal(game.state, 'calm');
  assert.ok(game.progress > 5, `progress ${game.progress}`);
});

test('websocket round-trip with mock SDK via server module shape', async () => {
  // Exercise the same Session wiring the server uses, over a real socket,
  // without the native SDK: a minimal ws server mirroring server.js.
  const http = require('http');
  const { WebSocketServer, WebSocket } = require('ws');
  const created = [];
  const httpServer = http.createServer();
  const wss = new WebSocketServer({ server: httpServer, path: '/stream', maxPayload: 512 * 1024 });
  wss.on('connection', (ws) => {
    const session = makeSession((options) => {
      const sdk = new FakeSdk(options);
      created.push(sdk);
      return sdk;
    });
    session.deps.send = (obj) => ws.send(JSON.stringify(obj));
    ws.on('message', (data, isBinary) => {
      if (isBinary) { session.pushFrame(Buffer.from(data)); return; }
      const msg = JSON.parse(data.toString());
      if (msg.type === 'start') session.start(msg.apiKey);
    });
    ws.on('close', () => session.close());
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  const client = new WebSocket(`ws://127.0.0.1:${port}/stream`);
  const messages = [];
  client.on('message', (d) => messages.push(JSON.parse(d.toString())));
  await new Promise((resolve) => client.on('open', resolve));
  client.send(JSON.stringify({ type: 'start', apiKey: 'test-key-123456' }));
  await new Promise((r) => setTimeout(r, 50));
  client.send(syntheticJpeg());
  client.send(syntheticJpeg());
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(messages[0].type, 'started');
  assert.equal(created[0].frames.length, 2);
  assert.ok(created[0].frames[1].timestampUs > created[0].frames[0].timestampUs);
  client.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(created[0].destroyed, true); // disconnect cleanup
  wss.close();
  httpServer.close();
});
