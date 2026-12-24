'use strict';
/**
 * Breathbound Supabase agent: runs on the VM (no inbound connectivity),
 * joins a Supabase Realtime broadcast channel as the "agent" side,
 * receives browser JPEG frames (base64 broadcast), feeds the
 * SmartSpectra SDK (lib/session.js, same as server.js / agent.js),
 * and broadcasts metrics JSON back. Replaces the Cloudflare relay,
 * whose isolate-local slots could not pair browser and VM sockets
 * landing in different colos.
 *
 * Channel: `breathbound-<accessToken>` — the access token is the
 * shared secret naming the channel; it is never logged.
 * Broadcast events:
 *   client -> agent  'ctl'   JSON control ({type:'start'|'stop'|...})
 *   client -> agent  'frame' {data: base64 JPEG, ts}
 *   agent  -> client 'msg'   session JSON (started/metrics/error/...)
 * Presence: both sides track {role}; client leave drops the session.
 *
 * Env:
 *   ACCESS_TOKEN  channel secret; default: .access-token next to this file
 *   SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY  override project (public key)
 *   https_proxy / HTTPS_PROXY  outbound proxy for the wss connection
 *   MAX_SESSION_MS, SMARTSPECTRA_SDK_DIR  as in server.js
 *
 * Privacy: API key arrives in the client's start message, lives only in
 * Session memory, never logged/stored. Frames transit Supabase Realtime
 * broadcast in memory and are never written to disk here.
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { createClient } = require('@supabase/supabase-js');
const { makeSession } = require('./lib/make-session');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://YOUR_PROJECT_REF.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY
  || 'YOUR_SUPABASE_PUBLISHABLE_KEY';
const MAX_FRAME_BYTES = 512 * 1024;

function log(msg) { console.log(`[agent-sb] ${msg}`); }

function readAccessToken() {
  if (process.env.ACCESS_TOKEN) return process.env.ACCESS_TOKEN.trim();
  try {
    return fs.readFileSync(path.join(__dirname, '.access-token'), 'utf8').trim();
  } catch { return ''; }
}

function channelNameForToken(token) {
  return `breathbound-${String(token || '').trim()}`;
}

/** ws transport that routes through the VM egress proxy when set. */
function makeProxyTransport(proxy) {
  if (!proxy) return WebSocket;
  return class ProxyWebSocket extends WebSocket {
    constructor(url, protocols) {
      super(url, protocols, { agent: new HttpsProxyAgent(proxy) });
    }
  };
}

/**
 * Adapter mimicking the slice of the ws socket interface the agent
 * logic uses: send(string|Buffer), on('message'|'close'), readyState.
 * Outbound sends become Supabase broadcast 'msg'; inbound ctl/frame
 * broadcasts are re-emitted as ws-style message events.
 */
class SupabaseSocketAdapter extends EventEmitter {
  constructor(channel, agentLog) {
    super();
    this.channel = channel;
    this.log = agentLog || (() => {});
    this.readyState = 0; // CONNECTING
  }

  send(data) {
    if (this.readyState !== 1) return Promise.resolve('error');
    let payload;
    if (Buffer.isBuffer(data)) {
      payload = { type: 'binary', data: data.toString('base64') };
    } else {
      try { payload = JSON.parse(String(data)); } catch { payload = { type: 'raw', data: String(data) }; }
    }
    return this.channel
      .send({ type: 'broadcast', event: 'msg', payload })
      .then((status) => {
        if (status !== 'ok') this.log(`broadcast msg not delivered (${status})`);
        return status;
      })
      .catch((err) => { this.log(`broadcast msg failed: ${err.message}`); return 'error'; });
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', 1000);
  }
}

function presenceHasRole(channel, role) {
  try {
    const state = channel.presenceState();
    return Object.values(state).some(
      (metas) => Array.isArray(metas) && metas.some((m) => m && m.role === role),
    );
  } catch { return false; }
}

/**
 * Create a reconnecting Supabase agent. Options are injectable:
 * { token, url, key, proxy, sessionFactory(send)->Session-like, log,
 *   supabaseFactory(url,key,options)->client, reconnectBaseMs,
 *   reconnectMaxMs }
 * Returns { start(), stop(), get connected(), get session() }.
 */
function createSupabaseAgent(options = {}) {
  const agentLog = options.log || log;
  const sessionFactory = options.sessionFactory || ((send) => makeSession(send, agentLog));
  const token = options.token ?? readAccessToken();
  if (!token) throw new Error('no access token: set ACCESS_TOKEN or .access-token');
  const url = options.url || SUPABASE_URL;
  const key = options.key || SUPABASE_KEY;
  const proxy = options.proxy ?? (process.env.https_proxy || process.env.HTTPS_PROXY || '');
  const supabaseFactory = options.supabaseFactory || ((u, k, opts) => createClient(u, k, opts));
  const baseMs = options.reconnectBaseMs ?? 1000;
  const maxMs = options.reconnectMaxMs ?? 30000;
  const channelName = channelNameForToken(token);

  let client = null;
  let channel = null;
  let adapter = null;
  let session = null;
  let stopped = false;
  let backoffMs = baseMs;
  let reconnectTimer = null;
  let clientOnline = false;

  function send(obj) {
    if (adapter && adapter.readyState === 1) adapter.send(JSON.stringify(obj));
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
    if (msg.type === 'start') {
      if (session && session.running) {
        // Client retries start until it sees this ack; just re-ack.
        send({ type: 'started', metrics: 'breathing', degraded: false });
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
    // relay ping etc.: nothing to do, Realtime keeps the socket alive.
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, maxMs);
    agentLog(`reconnecting in ${Math.round(delay / 100) / 10}s`);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, delay);
    if (reconnectTimer.unref) reconnectTimer.unref();
  }

  function teardownChannel() {
    if (adapter) { adapter.readyState = 3; adapter = null; }
    if (client && channel) {
      try { client.removeChannel(channel); } catch { /* noop */ }
    }
    channel = null;
    client = null;
    clientOnline = false;
  }

  function connect() {
    if (stopped) return;
    teardownChannel();
    client = supabaseFactory(url, key, {
      realtime: { transport: makeProxyTransport(proxy) },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    channel = client.channel(channelName, {
      config: {
        broadcast: { self: false, ack: true },
        presence: { key: `agent-${Math.random().toString(36).slice(2, 10)}` },
      },
    });
    adapter = new SupabaseSocketAdapter(channel, agentLog);
    const myAdapter = adapter;
    const myChannel = channel;

    myAdapter.on('message', (data, isBinary, clientTsMs) => {
      if (isBinary) {
        if (session) session.pushFrame(Buffer.isBuffer(data) ? data : Buffer.from(data), clientTsMs);
        return;
      }
      handleText(data.toString()).catch((err) => agentLog(`message handling failed: ${err.message}`));
    });
    myAdapter.on('close', () => {
      dropSession('channel closed').finally(scheduleReconnect);
    });

    myChannel.on('broadcast', { event: 'ctl' }, ({ payload }) => {
      if (myAdapter.readyState === 1) myAdapter.emit('message', JSON.stringify(payload || {}), false);
    });
    myChannel.on('broadcast', { event: 'frame' }, ({ payload }) => {
      if (myAdapter.readyState !== 1 || !payload || typeof payload.data !== 'string') return;
      // Reject oversize frames before decoding (base64 inflates ~4/3).
      if (payload.data.length > MAX_FRAME_BYTES * 1.4) return;
      const buf = Buffer.from(payload.data, 'base64');
      if (buf.length && buf.length <= MAX_FRAME_BYTES) myAdapter.emit('message', buf, true, payload.ts);
    });

    myChannel.on('presence', { event: 'sync' }, () => {
      const online = presenceHasRole(myChannel, 'client');
      if (online && !clientOnline) agentLog('browser client connected via Supabase');
      clientOnline = online;
    });
    myChannel.on('presence', { event: 'leave' }, ({ leftPresences }) => {
      const clientLeft = (leftPresences || []).some((m) => m && m.role === 'client');
      if (clientLeft && !presenceHasRole(myChannel, 'client')) {
        clientOnline = false;
        dropSession('client disconnected').catch(() => {});
      }
    });

    myChannel.subscribe(async (status, err) => {
      if (myAdapter !== adapter) return; // superseded by a reconnect
      if (status === 'SUBSCRIBED') {
        backoffMs = baseMs;
        myAdapter.readyState = 1;
        try { await myChannel.track({ role: 'agent', onlineAt: new Date().toISOString() }); } catch { /* noop */ }
        clientOnline = presenceHasRole(myChannel, 'client');
        agentLog(`connected to Supabase channel as agent (browser ${clientOnline ? 'already online' : 'not online yet'})`);
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        agentLog(`channel ${status.toLowerCase()}${err ? `: ${err.message || err}` : ''}`);
        myAdapter.close(); // drives dropSession + reconnect
      }
    });
  }

  return {
    start() { stopped = false; connect(); },
    async stop() {
      stopped = true;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      await dropSession('agent stopping');
      teardownChannel();
    },
    get connected() { return Boolean(adapter && adapter.readyState === 1); },
    get session() { return session; },
    get clientOnline() { return clientOnline; },
  };
}

if (require.main === module) {
  let agent;
  try {
    agent = createSupabaseAgent();
  } catch (err) {
    console.error(`[agent-sb] ${err.message}`);
    process.exit(1);
  }
  agent.start();
  const shutdown = () => agent.stop().finally(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  createSupabaseAgent, SupabaseSocketAdapter, channelNameForToken,
  readAccessToken, makeProxyTransport, SUPABASE_URL, SUPABASE_KEY,
};
