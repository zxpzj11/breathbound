'use strict';
/**
 * Breathbound relay agent: runs on the VM (no inbound connectivity),
 * connects OUTBOUND to the Cloudflare relay Worker as the "agent" side,
 * receives browser JPEG frames through the relay, feeds the SmartSpectra
 * SDK (lib/session.js, same as server.js), and sends metrics JSON back.
 *
 * Env:
 *   RELAY_URL    wss://<worker>.workers.dev/agent?token=ACCESS
 *                (or https://<worker>.workers.dev — /agent and the token
 *                from ACCESS_TOKEN/.access-token are appended)
 *   ACCESS_TOKEN relay token; default: .access-token file next to this file
 *   https_proxy / HTTPS_PROXY  outbound proxy for the wss connection
 *   MAX_SESSION_MS, SMARTSPECTRA_SDK_DIR  as in server.js
 *
 * Privacy: API key arrives in the client's start message, lives only in
 * Session memory, never logged/stored. Frames are never written to disk.
 * The relay token is never logged.
 */
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { makeSession } = require('./lib/make-session');

function log(msg) { console.log(`[agent] ${msg}`); }

function readAccessToken() {
  if (process.env.ACCESS_TOKEN) return process.env.ACCESS_TOKEN.trim();
  try {
    return fs.readFileSync(path.join(__dirname, '.access-token'), 'utf8').trim();
  } catch { return ''; }
}

/** Normalize RELAY_URL to wss://host/agent?token=... without logging it. */
function resolveRelayUrl(rawUrl, token) {
  if (!rawUrl) throw new Error('RELAY_URL is not set');
  const url = new URL(rawUrl);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.pathname === '/' || url.pathname === '') url.pathname = '/agent';
  if (!url.searchParams.get('token')) {
    if (!token) throw new Error('no relay token: set ACCESS_TOKEN or .access-token');
    url.searchParams.set('token', token);
  }
  return url.toString();
}

/**
 * Create a reconnecting agent. Options are injectable for tests:
 * { url, token, proxy, sessionFactory(send)->Session-like, log,
 *   WebSocketImpl, reconnectBaseMs, reconnectMaxMs, heartbeatMs,
 *   deadAfterMs }
 * Returns { start(), stop(), get connected(), get session() }.
 */
function createAgent(options = {}) {
  const agentLog = options.log || log;
  const sessionFactory = options.sessionFactory || ((send) => makeSession(send, agentLog));
  const WS = options.WebSocketImpl || WebSocket;
  const baseMs = options.reconnectBaseMs ?? 1000;
  const maxMs = options.reconnectMaxMs ?? 30000;
  const heartbeatMs = options.heartbeatMs ?? 25000;
  const deadAfterMs = options.deadAfterMs ?? 70000;
  const url = resolveRelayUrl(options.url || process.env.RELAY_URL, options.token ?? readAccessToken());
  const proxy = options.proxy ?? (process.env.https_proxy || process.env.HTTPS_PROXY || '');

  let ws = null;
  let session = null;
  let stopped = false;
  let backoffMs = baseMs;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let lastHeardAt = 0;

  function send(obj) {
    if (ws && ws.readyState === WS.OPEN) ws.send(JSON.stringify(obj));
  }

  async function dropSession(reason) {
    const s = session;
    session = null;
    if (s) { try { await s.close(); } catch { /* noop */ } }
    if (s) agentLog(`session dropped (${reason})`);
  }

  async function handleText(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg.type === 'relay') {
      if (msg.event === 'client-disconnected') await dropSession('client disconnected');
      else if (msg.event === 'client-connected') agentLog('browser client connected via relay');
      else if (msg.event === 'connected') {
        agentLog(`relay connected (browser ${msg.peerOnline ? 'already online' : 'not online yet'})`);
      }
      // ping/pong: lastHeardAt already updated by the message handler.
      return;
    }
    if (msg.type === 'start') {
      if (session && session.running) {
        send({ type: 'error', code: null, message: 'Session already running.' });
        return;
      }
      try {
        session = sessionFactory(send);
        session.start(msg.apiKey, { telemetry: msg.telemetry === true });
      } catch (err) {
        // session.start already sent a structured error to the client.
        agentLog(`start failed: code=${err && err.code} ${err && err.message}`);
        session = null;
      }
    } else if (msg.type === 'stop') {
      if (session) await session.stop('client');
      session = null;
    } else if (msg.type === 'stats') {
      send({ type: 'stats', ...(session ? session.stats() : { running: false }) });
    }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, maxMs);
    agentLog(`reconnecting in ${Math.round(delay / 100) / 10}s`);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, delay);
    if (reconnectTimer.unref) reconnectTimer.unref();
  }

  function connect() {
    if (stopped) return;
    const wsOptions = { maxPayload: 512 * 1024 };
    if (proxy && url.startsWith('wss:')) wsOptions.agent = new HttpsProxyAgent(proxy);
    ws = new WS(url, wsOptions);
    lastHeardAt = Date.now();

    ws.on('open', () => {
      backoffMs = baseMs;
      lastHeardAt = Date.now();
      agentLog('connected to relay as agent');
      clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (!ws || ws.readyState !== WS.OPEN) return;
        if (Date.now() - lastHeardAt > deadAfterMs) {
          agentLog('relay silent too long; terminating to reconnect');
          try { ws.terminate(); } catch { /* noop */ }
          return;
        }
        // App-level ping (relay answers pong) + protocol ping if available.
        send({ type: 'relay', event: 'ping' });
        try { if (ws.ping) ws.ping(); } catch { /* noop */ }
      }, heartbeatMs);
      if (heartbeatTimer.unref) heartbeatTimer.unref();
    });

    ws.on('message', (data, isBinary) => {
      lastHeardAt = Date.now();
      if (isBinary) {
        if (session) session.pushFrame(Buffer.isBuffer(data) ? data : Buffer.from(data));
        return;
      }
      handleText(data.toString()).catch((err) => agentLog(`message handling failed: ${err.message}`));
    });
    ws.on('pong', () => { lastHeardAt = Date.now(); });

    ws.on('close', (code) => {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      ws = null;
      dropSession('relay disconnected').finally(() => {
        if (!stopped) agentLog(`relay connection closed (code ${code})`);
        scheduleReconnect();
      });
    });
    ws.on('error', (err) => {
      // 'close' follows and drives reconnect; never log the URL/token.
      agentLog(`relay socket error: ${err && err.message}`);
    });
  }

  return {
    start() { stopped = false; connect(); },
    async stop() {
      stopped = true;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      await dropSession('agent stopping');
      if (ws) { try { ws.close(); } catch { /* noop */ } ws = null; }
    },
    get connected() { return Boolean(ws && ws.readyState === WS.OPEN); },
    get session() { return session; },
  };
}

if (require.main === module) {
  let agent;
  try {
    agent = createAgent();
  } catch (err) {
    console.error(`[agent] ${err.message}`);
    console.error('[agent] usage: RELAY_URL=wss://<worker>.workers.dev/agent node agent.js');
    process.exit(1);
  }
  agent.start();
  const shutdown = () => agent.stop().finally(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createAgent, resolveRelayUrl, readAccessToken };
