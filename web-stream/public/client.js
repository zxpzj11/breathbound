'use strict';
/**
 * Breathbound web-stream client.
 * Camera -> 640x480 canvas -> JPEG (~0.7) at 15fps -> WebSocket binary.
 * Backpressure: a frame is skipped (never queued) when the socket buffer
 * is backed up, so latency stays bounded on slow uplinks; the server
 * timestamps frames on arrival with a monotonic clock.
 * Game logic is the Electron app's tested src/game.js, served at /game.js.
 */
(function () {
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

  const FRAME_W = 640, FRAME_H = 480, TARGET_FPS = 15, JPEG_QUALITY = 0.7;
  const MAX_BUFFERED = 256 * 1024; // skip frames beyond this socket backlog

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

  let ws = null, stream = null, captureTimer = null, tickTimer = null;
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
  // Relay mode: page served by the Cloudflare relay Worker; the socket
  // goes to same-origin /client?token=... instead of the local /stream.
  const RELAY = window.BREATHBOUND_RELAY === true;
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
        `frames sent ${counters.sent}, skipped ${counters.skipped}, ` +
        `uplink ~${mbps.toFixed(2)} Mbps`;
    }
  }

  function captureFrame() {
    if (!ws || ws.readyState !== WebSocket.OPEN || !stream) return;
    if (ws.bufferedAmount > MAX_BUFFERED) { counters.skipped++; return; }
    const v = els.preview;
    if (!v.videoWidth) return;
    // Center-crop to 4:3, downscale to 640x480.
    const targetRatio = FRAME_W / FRAME_H;
    const srcRatio = v.videoWidth / v.videoHeight;
    let sw = v.videoWidth, sh = v.videoHeight, sx = 0, sy = 0;
    if (srcRatio > targetRatio) { sw = v.videoHeight * targetRatio; sx = (v.videoWidth - sw) / 2; }
    else { sh = v.videoWidth / targetRatio; sy = (v.videoHeight - sh) / 2; }
    ctx.drawImage(v, sx, sy, sw, sh, 0, 0, FRAME_W, FRAME_H);
    canvas.toBlob((blob) => {
      if (!blob || !ws || ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > MAX_BUFFERED) { counters.skipped++; return; }
      blob.arrayBuffer().then((buf) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(buf);
          counters.sent++; counters.bytes += buf.byteLength;
        }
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
      captureTimer = setInterval(captureFrame, 1000 / TARGET_FPS);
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
      } else if (msg.event === 'connected' && !msg.peerOnline) {
        setSignal('Connected to relay — waiting for the measurement server…', false);
      }
      // agent-online / ping / pong need no UI change.
    }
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

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsPath = RELAY
      ? `/client?token=${encodeURIComponent(els.accessToken.value.trim())}`
      : '/stream';
    ws = new WebSocket(`${proto}//${location.host}${wsPath}`);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'start',
        apiKey: els.apiKey.value.trim(),
        accessToken: els.accessToken.value.trim(),
        telemetry: els.telemetry.checked === true,
      }));
    };
    ws.onmessage = (ev) => { try { handleMessage(JSON.parse(ev.data)); } catch { /* noop */ } };
    ws.onclose = () => { if (stream) setSignal('Connection closed.', false); };
    ws.onerror = () => showError('WebSocket connection error.');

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
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (ws) {
      try { ws.send(JSON.stringify({ type: 'stop' })); } catch { /* noop */ }
      try { ws.close(); } catch { /* noop */ }
      ws = null;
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
