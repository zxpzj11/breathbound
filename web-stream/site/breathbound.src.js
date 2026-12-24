'use strict';
/**
 * Breathbound web-stream client.
 * Camera -> 384x288 canvas -> JPEG (~0.5) at 15fps -> base64 frames over
 * Supabase Realtime broadcast (channel `breathbound-<accessToken>`).
 * Backpressure: a frame is skipped (never queued) when too many frame
 * broadcasts are still in flight, so latency stays bounded on slow
 * uplinks; the server timestamps frames on arrival with a monotonic
 * clock. Hosted on superme.work; the VM agent joins the same channel.
 * Game logic is the Electron app's tested src/game.js (breathbound-game.js).
 */
const SUPABASE_URL = 'https://YOUR_PROJECT_REF.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'YOUR_SUPABASE_PUBLISHABLE_KEY';
// @supabase/supabase-js is inlined by esbuild (see build-client script);
// no CDN import at runtime, so the page works where jsDelivr is blocked.
function channelNameForToken(token) {
  return `breathbound-${String(token || '').trim()}`;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { channelNameForToken, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY };
}
(function () {
  if (typeof document === 'undefined') return;
  const G = window.BreathboundGame;
  const $ = (id) => document.getElementById(id);
  const els = {
    consent: $('consent'), telemetry: $('telemetry'), blinkPause: $('blinkPause'),
    apiKey: $('apiKey'), accessToken: $('accessToken'),
    start: $('start'), pause: $('pause'), stop: $('stop'),
    signal: $('signal'), error: $('error'), preview: $('preview'),
    orb: $('orb'), message: $('message'), stats: $('stats'),
    hudLevel: $('hudLevel'), hudBand: $('hudBand'), hudRate: $('hudRate'),
    hudPulse: $('hudPulse'), hudProgress: $('hudProgress'), hudScore: $('hudScore'),
  };

  const FRAME_W = 256, FRAME_H = 192, TARGET_FPS = 30, JPEG_QUALITY = 0.35;
  const MAX_IN_FLIGHT = 40; // fire-and-forget; cap only guards a stalled socket

  const VALIDATION_HINTS = {
    0: 'Signal good — face and chest in frame.',
    1: 'No face found — face the camera.',
    2: 'Multiple faces — only one person should be in frame.',
    3: 'Center your face in the frame.',
    5: 'Too dark — add light in front of you.',
    6: 'Too bright — reduce backlight.',
    7: 'Chest not visible — move back so your chest is in frame.',
    10: 'Camera tuning…',
    11: 'Frame rate too low — check your connection.',
    12: 'Too much motion — sit still.',
    13: 'Too close — move back a little.',
    14: 'Too far — move closer.',
    15: 'Face too high in frame.',
    16: 'Face too low in frame.',
    17: 'Face the camera directly.',
  };
  const ERROR_GUIDANCE = {
    2: 'Authentication failed — check the API key.',
    4: 'Credits exhausted on this API key.',
    5: 'Network error reaching Presage — check the server connection.',
    13: 'This API key is not authorized for the requested metrics.',
    14: 'Frame rate stayed too low; session ended. Check uplink bandwidth.',
  };

  let supabase = null, channel = null, channelReady = false, agentOnline = false;
  let framesInFlight = 0;
  let stream = null, captureTimer = null, tickTimer = null, startRetryTimer = null;
  let game = G.createGame();
  const rateSmoother = G.createSmoother(0.25);
  const pulseSmoother = G.createSmoother(0.2);
  const blinkGate = G.createBlinkGate();
  const latest = { rate: null, pulse: null, signalOk: false };
  const counters = { sent: 0, skipped: 0, bytes: 0, startedAt: 0 };
  const canvas = document.createElement('canvas');
  canvas.width = FRAME_W; canvas.height = FRAME_H;
  const ctx = canvas.getContext('2d');

  function setSignal(text, ok) {
    els.signal.textContent = text;
    els.signal.style.color = ok ? '#9fd8a8' : '#ffd166';
  }
  function showError(text) { els.error.textContent = text || ''; }
  // Always relay mode on superme.work: access token required.
  const RELAY = true;
  function refreshStart() {
    els.start.disabled = !(els.consent.checked && els.apiKey.value.trim() && !stream
      && (!RELAY || els.accessToken.value.trim()));
  }
  els.consent.addEventListener('change', refreshStart);
  els.apiKey.addEventListener('input', refreshStart);
  els.accessToken.addEventListener('input', refreshStart);

  function render() {
    const level = G.LEVELS[game.levelIndex];
    els.hudLevel.textContent = level.name;
    els.hudBand.textContent = `${level.band[0]}–${level.band[1]} /min`;
    els.hudRate.textContent = latest.rate ? `${latest.rate.toFixed(1)} /min` : '—';
    els.hudPulse.textContent = latest.pulse ? `${Math.round(latest.pulse)} bpm` : '—';
    els.hudProgress.textContent = `${Math.round(game.progress)}%`;
    els.hudScore.textContent = String(Math.round(game.score));
    els.message.textContent = game.message;
    els.orb.style.left = `calc(${game.progress}% - ${game.progress * 0.4}px)`;
    els.orb.classList.toggle('storm', game.state === 'storm');
    if (counters.startedAt) {
      const secs = (Date.now() - counters.startedAt) / 1000;
      const mbps = secs > 0 ? (counters.bytes * 8) / secs / 1e6 : 0;
      els.stats.textContent =
        `Frames sent ${counters.sent} · waiting ${Math.round(secs)}s · ` +
        `uplink ~${mbps.toFixed(2)} Mbps · ` +
        (latest.rate ? `breathing ${latest.rate.toFixed(1)}/min`
                     : 'waiting for first breathing value…');
    }
  }

  function arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
  }

  function captureFrame() {
    if (!channel || !channelReady || !stream) return;
    if (framesInFlight >= MAX_IN_FLIGHT) { counters.skipped++; return; }
    const v = els.preview;
    if (!v.videoWidth) return;
    // Center-crop to 4:3, downscale to 384x288.
    const targetRatio = FRAME_W / FRAME_H;
    const srcRatio = v.videoWidth / v.videoHeight;
    let sw = v.videoWidth, sh = v.videoHeight, sx = 0, sy = 0;
    if (srcRatio > targetRatio) { sw = v.videoHeight * targetRatio; sx = (v.videoWidth - sw) / 2; }
    else { sh = v.videoWidth / targetRatio; sy = (v.videoHeight - sh) / 2; }
    ctx.drawImage(v, sx, sy, sw, sh, 0, 0, FRAME_W, FRAME_H);
    canvas.toBlob((blob) => {
      if (!blob || !channel || !channelReady) return;
      if (framesInFlight >= MAX_IN_FLIGHT) { counters.skipped++; return; }
      blob.arrayBuffer().then((buf) => {
        if (!channel || !channelReady) return;
        framesInFlight++;
        channel.send({
          type: 'broadcast', event: 'frame',
          payload: { data: arrayBufferToBase64(buf), ts: Date.now() },
        }).then((status) => {
          framesInFlight--;
          if (status === 'ok') { counters.sent++; counters.bytes += buf.byteLength; }
          else counters.skipped++;
        }).catch(() => { framesInFlight--; counters.skipped++; });
      });
    }, 'image/jpeg', JPEG_QUALITY);
  }

  function handleMessage(msg) {
    if (msg.type === 'started') {
      setSignal(`Measuring (${msg.metrics}) — keep face and chest in frame. ` +
        'First values take ~10–30 seconds.', true);
      if (msg.degraded) {
        showError('Note: this API key is not authorized for every metric; ' +
          'started with a reduced set. Breathing still works.');
      }
      if (startRetryTimer) { clearInterval(startRetryTimer); startRetryTimer = null; }
      if (!captureTimer) captureTimer = setInterval(captureFrame, 1000 / TARGET_FPS);
    } else if (msg.type === 'metrics') {
      if (Number.isFinite(msg.rate)) {
        latest.rate = rateSmoother.push(msg.rate);
        latest.signalOk = msg.rateStable !== false;
      }
      if (Number.isFinite(msg.pulse)) latest.pulse = pulseSmoother.push(msg.pulse);
      if (els.blinkPause.checked && msg.blinkDetected !== null && msg.blinkStable !== false) {
        if (blinkGate.push(Boolean(msg.blinkDetected), performance.now())) togglePause();
      }
    } else if (msg.type === 'validation') {
      latest.signalOk = msg.code === 0 || msg.code === 10;
      setSignal(VALIDATION_HINTS[msg.code] || msg.hint || `Validation code ${msg.code}`,
        msg.code === 0);
    } else if (msg.type === 'error') {
      showError(ERROR_GUIDANCE[msg.code] || msg.message || 'Measurement error.');
      if (msg.code === 2 || msg.code === 4) stopAll();
    } else if (msg.type === 'stopped') {
      setSignal('Measurement stopped.', false);
    } else if (msg.type === 'relay') {
      if (msg.event === 'agent-offline') {
        setSignal('Measurement server disconnected.', false);
        showError('The measurement server went offline. Press Stop, wait a few seconds, then Start again.');
        if (captureTimer) { clearInterval(captureTimer); captureTimer = null; }
        if (startRetryTimer) { clearInterval(startRetryTimer); startRetryTimer = null; }
      } else if (msg.event === 'connected' && !msg.peerOnline) {
        setSignal('Connected — waiting for the measurement server…', false);
      }
      // agent-online / ping / pong need no UI change.
    }
  }

  function presenceHasAgent() {
    if (!channel) return false;
    return Object.values(channel.presenceState()).some(
      (metas) => Array.isArray(metas) && metas.some((m) => m && m.role === 'agent'));
  }

  async function connectChannel() {
    setSignal('Connecting to measurement channel…', false);
    let createClient;
    try {
      ({ createClient } = require('@supabase/supabase-js'));
    } catch (err) {
      showError(`Realtime library failed to load: ${err.message || err}`);
      setSignal('Connection failed.', false);
      throw err;
    }
    supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    channel = supabase.channel(channelNameForToken(els.accessToken.value), {
      config: {
        broadcast: { self: false, ack: false }, // ack round-trip throttled us to ~5fps
        presence: { key: `client-${Math.random().toString(36).slice(2, 10)}` },
      },
    });
    const myChannel = channel;
    myChannel.on('broadcast', { event: 'msg' }, ({ payload }) => {
      if (payload) handleMessage(payload);
    });
    myChannel.on('presence', { event: 'sync' }, () => {
      const online = presenceHasAgent();
      if (online && !agentOnline) setSignal('Measurement server online — starting…', true);
      if (!online && agentOnline && stream) {
        handleMessage({ type: 'relay', event: 'agent-offline' });
      }
      agentOnline = online;
    });
    myChannel.subscribe(async (status, err) => {
      if (myChannel !== channel) return;
      if (status === 'SUBSCRIBED') {
        channelReady = true;
        try { await myChannel.track({ role: 'client', onlineAt: new Date().toISOString() }); } catch { /* noop */ }
        agentOnline = presenceHasAgent();
        handleMessage({ type: 'relay', event: 'connected', peerOnline: agentOnline });
        const sendStart = () => myChannel.send({
          type: 'broadcast', event: 'ctl',
          payload: {
            type: 'start',
            apiKey: els.apiKey.value.trim(),
            telemetry: els.telemetry.checked === true,
          },
        });
        await sendStart();
        // Do not gate frame capture on the 'started' broadcast or on
        // presence sync: both can be lost/delayed on this relay.
        if (!captureTimer) captureTimer = setInterval(captureFrame, 1000 / TARGET_FPS);
        setSignal('Measuring — keep face and chest in the guide frame. First values take ~10-30 seconds.', true);
        if (startRetryTimer) clearInterval(startRetryTimer);
        startRetryTimer = setInterval(() => { sendStart().catch(() => {}); }, 4000);
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        channelReady = false;
        const detail = err && err.message ? ` (${err.message})` : '';
        setSignal(`Connection failed: ${status}${detail}`, false);
        showError(`Connection to the measurement channel failed: ${status}${detail}. Press Stop, then Start again.`);
      } else if (status === 'CLOSED') {
        channelReady = false;
        if (stream) setSignal('Connection closed.', false);
      }
    });
  }

  async function startAll() {
    showError('');
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
        audio: false,
      });
    } catch (err) {
      showError('Camera permission denied or no camera available.');
      return;
    }
    els.preview.srcObject = stream;
    game = G.resetGame();
    rateSmoother.reset(); pulseSmoother.reset(); blinkGate.reset();
    latest.rate = null; latest.pulse = null; latest.signalOk = false;
    counters.sent = 0; counters.skipped = 0; counters.bytes = 0;
    counters.startedAt = Date.now();
    framesInFlight = 0; channelReady = false; agentOnline = false;

    connectChannel().catch((err) => {
      showError(`Could not connect to the measurement channel: ${err.message || err}`);
    });

    G.startGame(game);
    let lastTick = performance.now();
    tickTimer = setInterval(() => {
      const now = performance.now();
      G.tickGame(game, { rate: latest.rate, pulse: latest.pulse, signalOk: latest.signalOk },
        (now - lastTick) / 1000);
      lastTick = now;
      render();
      if (game.phase === 'complete') {
        const s = G.summarize(game);
        els.message.textContent =
          `Journey complete — score ${s.score}, calm ${s.calmSeconds}s` +
          (s.lastBreathingRate ? `, last breathing ${s.lastBreathingRate}/min` : '') +
          (s.lastPulse ? `, pulse ${s.lastPulse} bpm` : '') + '.';
      }
    }, 250);

    els.start.disabled = true;
    els.pause.disabled = false;
    els.stop.disabled = false;
    setSignal('Connecting…', false);
    render();
  }

  function togglePause() {
    if (game.phase === 'playing') { G.pauseGame(game); els.pause.textContent = 'Resume'; }
    else if (game.phase === 'paused') { G.startGame(game); els.pause.textContent = 'Pause'; }
    render();
  }

  function stopAll() {
    if (captureTimer) { clearInterval(captureTimer); captureTimer = null; }
        if (startRetryTimer) { clearInterval(startRetryTimer); startRetryTimer = null; }
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (channel) {
      const ch = channel;
      const sb = supabase;
      channel = null; supabase = null; channelReady = false; agentOnline = false;
      framesInFlight = 0;
      // Best-effort stop, then leave the channel (presence leave also
      // tells the agent to drop the session).
      Promise.resolve(ch.send({
        type: 'broadcast', event: 'ctl', payload: { type: 'stop' },
      })).catch(() => {}).finally(() => {
        try { ch.untrack(); } catch { /* noop */ }
        if (sb) { try { sb.removeChannel(ch); } catch { /* noop */ } }
      });
    }
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
      els.preview.srcObject = null;
    }
    latest.signalOk = false;
    els.pause.disabled = true;
    els.stop.disabled = true;
    els.pause.textContent = 'Pause';
    setSignal('Camera off.', false);
    refreshStart();
    render();
  }

  els.start.addEventListener('click', startAll);
  els.pause.addEventListener('click', togglePause);
  els.stop.addEventListener('click', stopAll);
  document.addEventListener('keydown', (ev) => {
    if (ev.code === 'Space' && stream && ev.target === document.body) {
      ev.preventDefault(); togglePause();
    }
  });
  render();
})();
