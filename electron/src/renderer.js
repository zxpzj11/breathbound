'use strict';
/**
 * Breathbound renderer.
 * Real path: SmartSpectraSDK from @smartspectra/node-sdk/renderer +
 * decodeMetrics from @smartspectra/node-sdk/messages (official Electron
 * integration pattern). Demo path is explicitly simulated and labelled.
 */
const {
  SmartSpectraSDK, ProcessingStatus, ValidationCode, MetricType, breathingMetrics,
} = require('@smartspectra/node-sdk/renderer');
const { decodeMetrics } = require('@smartspectra/node-sdk/messages');
const {
  LEVELS, createSmoother, createGame, tickGame, startGame, pauseGame,
  createBlinkGate, summarize, clamp,
} = require('./game');

const $ = (id) => document.getElementById(id);
const els = {
  banner: $('mode-banner'), consent: $('consent-check'), telemetry: $('telemetry-check'),
  blink: $('blink-check'), largeText: $('large-text-check'), apiKey: $('api-key'),
  keyStatus: $('key-status'), preview: $('preview'), signal: $('signal-quality'),
  canvas: $('game-canvas'), rate: $('hud-rate'), pulse: $('hud-pulse'),
  level: $('hud-level'), score: $('hud-score'), journey: $('journey'),
  message: $('game-message'), error: $('error-box'), summary: $('summary'),
  start: $('btn-start'), pause: $('btn-pause'), stop: $('btn-stop'),
  reset: $('btn-reset'), demo: $('btn-demo'),
};

const VALIDATION_HINTS = {
  [ValidationCode.kOk]: 'Signal good — face and chest visible.',
  [ValidationCode.kNoFaceFound]: 'No face found — sit facing the camera.',
  [ValidationCode.kMultipleFacesFound]: 'Multiple faces — only one player, please.',
  [ValidationCode.kFaceNotCentered]: 'Center your face in the preview.',
  [ValidationCode.kTooDark]: 'Too dark — add light in front of you.',
  [ValidationCode.kTooBright]: 'Too bright — reduce backlight/glare.',
  [ValidationCode.kChestNotVisible]: 'Chest not visible — move back a little.',
  [ValidationCode.kCameraTuning]: 'Camera tuning… hold still a moment.',
  [ValidationCode.kFrameRateTooLow]: 'Frame rate low — close heavy apps / improve light.',
  [ValidationCode.kExcessiveMotion]: 'Too much motion — settle into your chair.',
  [ValidationCode.kFaceTooClose]: 'Too close — move back.',
  [ValidationCode.kFaceTooFar]: 'Too far — move closer.',
  [ValidationCode.kFaceTooHigh]: 'Face too high — lower the camera or sit lower.',
  [ValidationCode.kFaceTooLow]: 'Face too low — raise the camera or sit higher.',
  [ValidationCode.kFaceNotForward]: 'Face the camera straight on.',
};

const ERROR_GUIDANCE = {
  2: 'Authentication failed. Check the API key (get one at physiology.presagetech.com) and try again.',
  3: 'SDK configuration failed. Restart the app; if it persists, check requested metrics/platform support.',
  4: 'Presage credit exhausted for this key. Check your Presage account.',
  5: 'Network error reaching Presage. Check your connection and retry.',
  6: 'Presage server error. Wait a moment and retry.',
  7: 'Camera unavailable. Check OS camera permission and that no other app is using it.',
  13: 'A requested metric is not authorized for this key. Breathbound will retry with fewer metrics.',
  14: 'Frame rate stayed too low. Improve lighting and close heavy apps, then retry.',
};

let config = { demo: false, apiKey: '', apiKeySource: 'none', sdkAvailable: true };
let sdk = null;
let demoTimer = null;
let game = createGame();
let rateSmoother = createSmoother(0.25);
let pulseSmoother = createSmoother(0.3);
let blinkGate = createBlinkGate();
let latest = { rate: null, pulse: null, trace: null, signalOk: false, confidence: null };
let traceWindow = [];
let lastTickAt = performance.now();
let running = false;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function showError(text) {
  els.error.hidden = !text;
  els.error.textContent = text || '';
}
function setSignal(text, ok) {
  els.signal.textContent = text;
  els.signal.className = 'signal' + (ok ? ' ok' : '');
}
function refreshStartEnabled() {
  const hasKey = Boolean(els.apiKey.value.trim() || config.apiKey);
  els.start.disabled = !(els.consent.checked && hasKey && !running);
  els.keyStatus.textContent = config.apiKeySource === 'environment'
    ? 'API key loaded from SMARTSPECTRA_API_KEY environment variable.'
    : config.apiKeySource === 'saved'
      ? 'API key loaded from local saved settings. Delete local data below to erase it.'
      : 'No API key yet — paste one above or set SMARTSPECTRA_API_KEY. Demo mode needs no key.';
}

function lastSample(arr) {
  if (!arr || arr.length === 0) return null;
  return arr[arr.length - 1];
}

function handleDecoded(metrics) {
  const rateSample = lastSample(metrics.breathing && metrics.breathing.rate);
  if (rateSample && Number.isFinite(rateSample.value)) {
    latest.rate = rateSmoother.push(rateSample.value);
    latest.confidence = Number.isFinite(rateSample.confidence) ? rateSample.confidence : null;
    latest.signalOk = rateSample.stable !== false;
  }
  const traceSample = lastSample(metrics.breathing && metrics.breathing.upperTrace);
  if (traceSample && Number.isFinite(traceSample.value)) {
    latest.trace = traceSample.value;
    traceWindow.push(traceSample.value);
    if (traceWindow.length > 240) traceWindow.shift();
  }
  const pulseSample = lastSample(metrics.cardio && metrics.cardio.pulseRate);
  if (pulseSample && Number.isFinite(pulseSample.value)) {
    latest.pulse = pulseSmoother.push(pulseSample.value);
  }
  const blinkSample = lastSample(metrics.face && metrics.face.blinking);
  if (els.blink.checked && blinkSample && blinkSample.stable !== false) {
    if (blinkGate.push(Boolean(blinkSample.detected), performance.now())) {
      togglePause('Double-blink detected — ' + (game.phase === 'paused' ? 'resumed.' : 'paused.'));
    }
  }
}

function buildSdk(requestedMetrics) {
  const instance = new SmartSpectraSDK({
    apiKey: els.apiKey.value.trim() || config.apiKey,
    requestedMetrics,
    enableAccumulatedOutput: false,
    enableTelemetry: els.telemetry.checked === true, // off by default
  });
  instance.on('streamAvailable', (stream) => {
    els.preview.srcObject = stream;
    els.preview.play().catch(() => {});
  });
  instance.on('processingStatus', (status) => {
    if (status === ProcessingStatus.kRunning) setSignal('Measuring… keep face and chest in frame.', true);
    if (status === ProcessingStatus.kError) setSignal('SDK error — see message below.', false);
  });
  instance.on('validationStatus', (code, _ts, hint) => {
    latest.signalOk = code === ValidationCode.kOk || code === ValidationCode.kCameraTuning;
    setSignal((VALIDATION_HINTS[code] || `Validation code ${code}`) + (hint ? ` (${hint})` : ''),
      code === ValidationCode.kOk);
  });
  instance.on('metrics', (buf) => {
    try {
      const decoded = decodeMetrics(buf);
      if (decoded && !Buffer.isBuffer(decoded)) handleDecoded(decoded);
    } catch (err) {
      console.error('[breathbound] decodeMetrics failed:', err);
    }
  });
  instance.on('error', (code, message, retryable) => {
    showError(`${ERROR_GUIDANCE[code] || message || 'SmartSpectra error'}${retryable ? ' (retryable)' : ''}`);
  });
  return instance;
}

async function startReal() {
  showError('');
  if (!config.sdkAvailable) {
    showError('SmartSpectra native binding unavailable on this machine. Supported: macOS Apple Silicon, Linux x64/arm64 (glibc 2.35+), Windows x64. You can still try Demo mode.');
    return;
  }
  // Full request first; fall back gracefully if the key is not authorized
  // for pulse/blink so breathing (the core signal) still works.
  const attempts = [
    [...breathingMetrics, MetricType.PULSE_RATE, MetricType.BLINKING],
    [...breathingMetrics, MetricType.PULSE_RATE],
    [...breathingMetrics],
  ];
  let lastError = null;
  for (let i = 0; i < attempts.length; i++) {
    try {
      sdk = buildSdk(attempts[i]);
      await sdk.start();
      if (i > 0) {
        showError('Note: this API key is not authorized for every requested metric, so Breathbound started with breathing' +
          (i === 1 ? ' + pulse only (blink pause unavailable).' : ' only (pulse/blink unavailable).'));
      }
      running = true;
      startGame(game);
      els.pause.disabled = false;
      els.stop.disabled = false;
      refreshStartEnabled();
      return;
    } catch (err) {
      lastError = err;
      try { if (sdk) sdk.destroy(); } catch { /* noop */ }
      sdk = null;
      if (err && err.code !== 13) break; // only metric-authorization falls back
    }
  }
  const code = lastError && lastError.code;
  showError(ERROR_GUIDANCE[code] || (lastError && lastError.message) ||
    'Could not start measurement. Check API key, camera permission, and network.');
  setSignal('Camera off', false);
}

function startDemo() {
  stopDemo();
  els.banner.hidden = false;
  els.banner.textContent = 'Demo mode (simulated signals, not for judging) — no camera, no SDK measurement.';
  setSignal('Demo mode: simulated breathing/pulse.', true);
  running = true;
  startGame(game);
  els.pause.disabled = false;
  els.stop.disabled = false;
  refreshStartEnabled();
  const t0 = performance.now();
  demoTimer = setInterval(() => {
    const t = (performance.now() - t0) / 1000;
    // Simulated: starts brisk, settles into the calm band, brief storm.
    const rate = t < 8 ? 15 - t * 0.6 : (t > 45 && t < 55 ? 18 : 8 + Math.sin(t / 6));
    latest.rate = rateSmoother.push(rate);
    latest.pulse = pulseSmoother.push(74 - Math.min(8, t / 8) + Math.sin(t / 4));
    latest.trace = Math.sin(t * (rate / 60) * Math.PI * 2);
    traceWindow.push(latest.trace);
    if (traceWindow.length > 240) traceWindow.shift();
    latest.signalOk = true;
  }, 250);
}
function stopDemo() {
  if (demoTimer) clearInterval(demoTimer);
  demoTimer = null;
}

async function stopAll() {
  stopDemo();
  if (sdk) {
    try { await sdk.stop(); } catch { /* noop */ }
    try { sdk.destroy(); } catch { /* noop */ }
    sdk = null;
  }
  running = false;
  els.preview.srcObject = null;
  setSignal('Camera off', false);
  els.pause.disabled = true;
  els.stop.disabled = true;
  const s = summarize(game);
  els.summary.textContent =
    `Session summary (local only, not saved): ${s.progressPercent}% of journey, score ${s.score}, ` +
    `calm ${s.calmSeconds}s, storm ${s.stormSeconds}s` +
    (s.lastBreathingRate ? `, last breathing ${s.lastBreathingRate} br/min` : '') +
    (s.lastPulse ? `, last pulse ${s.lastPulse} bpm` : '') + '.';
  refreshStartEnabled();
}

function togglePause(note) {
  if (game.phase === 'playing') { pauseGame(game); els.pause.textContent = '▶ Resume (Space)'; }
  else if (game.phase === 'paused') { startGame(game); els.pause.textContent = '⏸ Pause (Space)'; }
  if (note) els.message.textContent = note;
}

function drawScene(now) {
  const ctx = els.canvas.getContext('2d');
  const W = els.canvas.width; const H = els.canvas.height;
  const level = LEVELS[game.levelIndex];
  const sky = ctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, game.state === 'storm' ? '#312e81' : '#172554');
  sky.addColorStop(1, game.state === 'storm' ? '#581c87' : '#0f766e');
  ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);

  // Gates
  for (let i = 0; i < 3; i++) {
    const x = 110 + i * 210;
    ctx.strokeStyle = i <= game.levelIndex ? '#5eead4' : 'rgba(255,255,255,.35)';
    ctx.lineWidth = i === game.levelIndex ? 6 : 3;
    ctx.beginPath(); ctx.arc(x, H / 2, 74, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.font = 'bold 15px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(LEVELS[i].name, x, 42);
    ctx.font = '13px sans-serif';
    ctx.fillText(`calm ${LEVELS[i].band[0]}–${LEVELS[i].band[1]} br/min`, x, H - 18);
  }

  // Orb travels left->right with progress; height follows chest trace.
  const orbX = 60 + (W - 120) * (game.progress / 100);
  let traceNorm = 0;
  if (traceWindow.length > 4) {
    const min = Math.min(...traceWindow); const max = Math.max(...traceWindow);
    if (max > min) traceNorm = ((latest.trace ?? min) - min) / (max - min) * 2 - 1;
  }
  const bob = reducedMotion ? 0 : Math.sin(now / 900) * 6;
  const orbY = H / 2 - traceNorm * 46 + bob;
  const glow = ctx.createRadialGradient(orbX, orbY, 4, orbX, orbY, 54);
  glow.addColorStop(0, 'rgba(253,224,171,1)');
  glow.addColorStop(0.45, game.state === 'storm' ? 'rgba(248,113,113,.75)' : 'rgba(94,234,212,.75)');
  glow.addColorStop(1, 'rgba(94,234,212,0)');
  ctx.fillStyle = glow;
  ctx.beginPath(); ctx.arc(orbX, orbY, 54, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#fff7ed';
  ctx.beginPath(); ctx.arc(orbX, orbY, 17, 0, Math.PI * 2); ctx.fill();

  if (game.state === 'storm' && !reducedMotion) {
    ctx.strokeStyle = 'rgba(255,255,255,.55)'; ctx.lineWidth = 2;
    for (let i = 0; i < 26; i++) {
      const x = ((i * 97 + now / 6) % W);
      const y = (i * 53) % H;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - 22, y + 9); ctx.stroke();
    }
  }
  ctx.fillStyle = '#fff'; ctx.font = 'bold 16px sans-serif'; ctx.textAlign = 'left';
  ctx.fillText(level.name, 16, 28);
}

function frame(now) {
  const dt = (now - lastTickAt) / 1000;
  lastTickAt = now;
  if (running && game.phase === 'playing') {
    tickGame(game, { rate: latest.rate, pulse: latest.pulse, signalOk: latest.signalOk }, dt);
  }
  els.rate.textContent = latest.rate === null ? '—' : latest.rate.toFixed(1);
  els.pulse.textContent = latest.pulse === null ? '—' : String(Math.round(latest.pulse));
  els.level.textContent = `${game.levelIndex + 1} / 3`;
  els.score.textContent = String(Math.round(game.score));
  els.journey.value = game.progress;
  if (game.phase === 'playing' || game.phase === 'complete') els.message.textContent = game.message;
  drawScene(now);
  requestAnimationFrame(frame);
}

async function init() {
  try { config = await window.breathbound.getConfig(); } catch { /* defaults */ }
  els.telemetry.checked = config.telemetryOptIn === true;
  els.blink.checked = config.blinkPause === true;
  els.largeText.checked = config.largeText === true;
  document.body.classList.toggle('large-text', els.largeText.checked);
  if (config.apiKeySource === 'saved') els.apiKey.placeholder = 'Saved key on file (paste to replace)';
  refreshStartEnabled();
  if (config.demo) {
    els.consent.checked = true;
    startDemo();
  }
  requestAnimationFrame(frame);
}

els.consent.addEventListener('change', refreshStartEnabled);
els.apiKey.addEventListener('input', refreshStartEnabled);
els.telemetry.addEventListener('change', () =>
  window.breathbound.saveSettings({ telemetryOptIn: els.telemetry.checked }));
els.blink.addEventListener('change', () =>
  window.breathbound.saveSettings({ blinkPause: els.blink.checked }));
els.largeText.addEventListener('change', () => {
  document.body.classList.toggle('large-text', els.largeText.checked);
  window.breathbound.saveSettings({ largeText: els.largeText.checked });
});
$('save-key').addEventListener('click', async () => {
  const key = els.apiKey.value.trim();
  if (!key) { showError('Paste an API key first, or set SMARTSPECTRA_API_KEY in your shell.'); return; }
  await window.breathbound.saveSettings({ apiKey: key });
  config.apiKey = key; config.apiKeySource = 'saved';
  els.apiKey.value = '';
  els.apiKey.placeholder = 'Saved key on file (paste to replace)';
  showError('');
  refreshStartEnabled();
});
$('get-key').addEventListener('click', () =>
  window.breathbound.openExternal('https://physiology.presagetech.com/'));
els.start.addEventListener('click', () => { els.banner.hidden = true; startReal(); });
els.demo.addEventListener('click', () => {
  if (!els.consent.checked) els.consent.checked = true;
  startDemo();
});
els.pause.addEventListener('click', () => togglePause());
els.stop.addEventListener('click', stopAll);
els.reset.addEventListener('click', async () => {
  await stopAll();
  game = createGame();
  rateSmoother.reset(); pulseSmoother.reset(); blinkGate.reset();
  latest = { rate: null, pulse: null, trace: null, signalOk: false, confidence: null };
  traceWindow = [];
  els.summary.textContent = '';
  els.message.textContent = 'Reset. Press Start when ready.';
});
$('btn-delete-data').addEventListener('click', async () => {
  await stopAll();
  await window.breathbound.deleteLocalData();
  config.apiKey = ''; config.apiKeySource = 'none';
  els.apiKey.value = '';
  els.telemetry.checked = false; els.blink.checked = false;
  els.summary.textContent = 'Local data deleted: saved API key and settings erased.';
  refreshStartEnabled();
});
document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && running && !/INPUT|BUTTON/.test(document.activeElement.tagName)) {
    e.preventDefault();
    togglePause();
  }
});
window.addEventListener('beforeunload', () => {
  stopDemo();
  if (sdk) { try { sdk.destroy(); } catch { /* noop */ } }
});

init();
