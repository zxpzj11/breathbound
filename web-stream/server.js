'use strict';
/**
 * Breathbound web-stream server (prototype, local only by default).
 *
 * Serves the browser client and accepts one WebSocket measurement
 * session at a time: browser sends JPEG camera frames (binary) after a
 * {type:'start', apiKey} control message; the server feeds them to the
 * SmartSpectra Node SDK via useCustomInput()/sendFrame() and streams
 * metrics/validation/errors back as JSON.
 *
 * Privacy rules enforced here:
 * - API key: memory only for the session, never logged/stored/echoed.
 * - Frames: decoded in memory, pushed to the SDK, never written to disk.
 * - Binds 127.0.0.1 unless HOST is set. If you expose it (tunnel), set
 *   ACCESS_TOKEN so only your browser can start a session.
 *
 * Env: PORT (default 8787), HOST (default 127.0.0.1),
 *      ACCESS_TOKEN (optional shared secret the client must present),
 *      SMARTSPECTRA_SDK_DIR (default ../breathbound/node_modules/@smartspectra/node-sdk),
 *      MAX_SESSION_MS (default 600000).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { makeSession: makeSdkSession } = require('./lib/make-session');
const { MAX_FRAME_BYTES } = require('./lib/frame-pipeline');

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';
const GAME_JS = path.join(__dirname, '..', 'breathbound', 'src', 'game.js');

function log(msg) { console.log(`[web-stream] ${msg}`); }

function makeSession(send) { return makeSdkSession(send, log); }

// --- Static client ---
const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/index.html': ['public/index.html', 'text/html; charset=utf-8'],
  '/client.js': ['public/client.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['public/styles.css', 'text/css; charset=utf-8'],
};

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/game.js') {
    // Reuse the Electron app's tested game logic verbatim, wrapped for
    // the browser (it is CommonJS).
    try {
      const src = fs.readFileSync(GAME_JS, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(`var module = { exports: {} };\n${src}\nwindow.BreathboundGame = module.exports;\n`);
    } catch {
      res.writeHead(500); res.end('game.js unavailable');
    }
    return;
  }
  if (url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, sessionActive: Boolean(activeSession && activeSession.running) }));
    return;
  }
  const entry = STATIC[url];
  if (!entry) { res.writeHead(404); res.end('not found'); return; }
  fs.readFile(path.join(__dirname, entry[0]), (err, data) => {
    if (err) { res.writeHead(500); res.end('read error'); return; }
    res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': 'no-store' });
    res.end(data);
  });
});

// --- WebSocket: single active measurement session ---
let activeSession = null;
const wss = new WebSocketServer({ server, path: '/stream', maxPayload: MAX_FRAME_BYTES });

wss.on('connection', (ws) => {
  let session = null;
  const send = (obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };
  send({ type: 'hello', tokenRequired: Boolean(ACCESS_TOKEN) });

  ws.on('message', async (data, isBinary) => {
    if (isBinary) {
      if (session) session.pushFrame(Buffer.isBuffer(data) ? data : Buffer.from(data));
      return;
    }
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.type === 'start') {
      if (ACCESS_TOKEN && msg.accessToken !== ACCESS_TOKEN) {
        send({ type: 'error', code: null, message: 'Invalid access token.' });
        return;
      }
      if (activeSession && activeSession.running) {
        send({ type: 'error', code: null, message: 'Another measurement session is already running.' });
        return;
      }
      if (session && session.running) {
        send({ type: 'error', code: null, message: 'Session already running on this connection.' });
        return;
      }
      try {
        session = makeSession(send);
        activeSession = session;
        session.start(msg.apiKey, { telemetry: msg.telemetry === true });
      } catch (err) {
        // session.start already sent a structured error to the client.
        log(`start failed: code=${err && err.code} ${err && err.message}`);
        if (activeSession === session) activeSession = null;
        session = null;
      }
    } else if (msg.type === 'stop') {
      if (session) await session.stop('client');
      if (activeSession === session) activeSession = null;
      session = null;
    } else if (msg.type === 'stats') {
      send({ type: 'stats', ...(session ? session.stats() : { running: false }) });
    }
  });

  ws.on('close', async () => {
    if (session) await session.close();
    if (activeSession === session) activeSession = null;
    session = null;
  });
  ws.on('error', () => { /* close handler cleans up */ });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    log(`listening on http://${HOST}:${PORT} (local only unless HOST/tunnel set)`);
    if (!ACCESS_TOKEN) log('ACCESS_TOKEN not set — set one before exposing via any tunnel');
  });
}

module.exports = { server, wss };
