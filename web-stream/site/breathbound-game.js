/* Breathbound game logic (copy of breathbound/src/game.js), browser-wrapped. */
var module = { exports: {} };
'use strict';
/**
 * Breathbound game logic — pure, dependency-free, unit-tested.
 *
 * The player sails a light-orb through three sky gates. Keeping the
 * (smoothed) breathing rate inside the level's calm band moves the orb
 * forward and grows the score; breathing much faster than the band raises
 * a storm that slows progress; losing the signal pauses progress without
 * penalty. This is a game/wellbeing mechanic, not a health measurement:
 * the bands are game targets, not medical advice.
 */

const LEVELS = [
  { name: 'Gate of Dawn', band: [6, 12], stormAt: 16 },
  { name: 'Gate of Clouds', band: [5.5, 11], stormAt: 15 },
  { name: 'Gate of Still Air', band: [5, 10], stormAt: 14 },
];

const JOURNEY_SECONDS_AT_CALM = 100; // ~2 min journey allowing warm-up

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

/** Exponential moving average with outlier rejection for rate samples. */
function createSmoother(alpha = 0.25) {
  let value = null;
  return {
    push(sample) {
      if (!Number.isFinite(sample) || sample <= 0 || sample > 60) return value;
      if (value === null) { value = sample; return value; }
      // Reject wild jumps (sensor artefacts) unless they persist: cap the
      // per-sample move so one bad sample cannot flip the game state.
      const capped = clamp(sample, value - 6, value + 6);
      value = value + alpha * (capped - value);
      return value;
    },
    get value() { return value; },
    reset() { value = null; },
  };
}

function classify(rate, level) {
  if (!Number.isFinite(rate)) return 'no-signal';
  const [lo, hi] = level.band;
  if (rate >= lo && rate <= hi) return 'calm';
  if (rate > level.stormAt) return 'storm';
  if (rate > hi) return 'brisk';
  return 'slow';
}

function createGame() {
  return {
    phase: 'ready', // ready | playing | paused | complete
    progress: 0, // 0..100 across the whole journey
    levelIndex: 0,
    score: 0,
    calmSeconds: 0,
    stormSeconds: 0,
    elapsedSeconds: 0,
    state: 'no-signal',
    rate: null,
    pulse: null,
    message: 'Press Start when you are ready.',
  };
}

function levelForProgress(progress) {
  if (progress >= 100) return LEVELS.length - 1;
  return Math.min(LEVELS.length - 1, Math.floor(progress / (100 / LEVELS.length)));
}

/**
 * Advance the game.
 * input: { rate (smoothed br/min or null), pulse (bpm or null),
 *          signalOk (boolean — validation OK / stable sample) }
 * dt: seconds since last tick (clamped internally).
 */
function tickGame(game, input, dt) {
  if (game.phase !== 'playing') return game;
  const step = clamp(Number(dt) || 0, 0, 1);
  game.elapsedSeconds += step;
  game.levelIndex = levelForProgress(game.progress);
  const level = LEVELS[game.levelIndex];

  const rate = input && Number.isFinite(input.rate) ? input.rate : null;
  game.rate = rate;
  if (input && Number.isFinite(input.pulse)) game.pulse = input.pulse;

  if (!input || !input.signalOk || rate === null) {
    game.state = 'no-signal';
    game.message = 'Signal lost — progress is paused, no penalty. Check light and framing.';
    return game;
  }

  game.state = classify(rate, level);
  const baseSpeed = 100 / JOURNEY_SECONDS_AT_CALM; // % per second at calm

  if (game.state === 'calm') {
    game.calmSeconds += step;
    game.progress += baseSpeed * step;
    game.score += Math.round(10 * step * 10) / 10;
    game.message = 'Steady breathing — the orb glides forward.';
  } else if (game.state === 'slow') {
    game.progress += baseSpeed * 0.5 * step;
    game.score += Math.round(4 * step * 10) / 10;
    game.message = 'Very slow — gentle drift. Breathe naturally; do not force it.';
  } else if (game.state === 'brisk') {
    game.progress += baseSpeed * 0.25 * step;
    game.message = 'A little fast — lengthen the exhale to enter the calm band.';
  } else if (game.state === 'storm') {
    game.stormSeconds += step;
    game.progress = Math.max(0, game.progress - baseSpeed * 0.15 * step);
    game.message = 'Storm winds — slow down. Long, easy exhales calm the sky.';
  }

  game.progress = clamp(game.progress, 0, 100);
  game.levelIndex = levelForProgress(game.progress);
  if (game.progress >= 100) {
    game.phase = 'complete';
    game.message = 'Journey complete. Notice how you feel, then stop whenever you like.';
  }
  return game;
}

function startGame(game) {
  if (game.phase === 'ready' || game.phase === 'paused') game.phase = 'playing';
  return game;
}
function pauseGame(game) {
  if (game.phase === 'playing') game.phase = 'paused';
  return game;
}
function resetGame() { return createGame(); }

/**
 * Deliberate double-blink detector for optional hands-free pause.
 * Natural blinking is frequent, so this requires two detected rising
 * edges inside a short window and then cools down. It is OFF by default
 * in the UI and must be verified with a real camera before relying on it.
 */
function createBlinkGate({ windowMs = 1200, cooldownMs = 4000 } = {}) {
  let lastEdgeAt = null;
  let lastTriggerAt = -Infinity;
  let wasDetected = false;
  return {
    /** Returns true exactly once when a deliberate double-blink fires. */
    push(detected, nowMs) {
      const edge = Boolean(detected) && !wasDetected;
      wasDetected = Boolean(detected);
      if (!edge) return false;
      if (nowMs - lastTriggerAt < cooldownMs) { lastEdgeAt = nowMs; return false; }
      if (lastEdgeAt !== null && nowMs - lastEdgeAt <= windowMs) {
        lastEdgeAt = null;
        lastTriggerAt = nowMs;
        return true;
      }
      lastEdgeAt = nowMs;
      return false;
    },
    reset() { lastEdgeAt = null; wasDetected = false; },
  };
}

function summarize(game) {
  return {
    completed: game.phase === 'complete',
    progressPercent: Math.round(game.progress),
    score: Math.round(game.score),
    calmSeconds: Math.round(game.calmSeconds),
    stormSeconds: Math.round(game.stormSeconds),
    elapsedSeconds: Math.round(game.elapsedSeconds),
    lastBreathingRate: game.rate === null ? null : Math.round(game.rate * 10) / 10,
    lastPulse: game.pulse === null ? null : Math.round(game.pulse),
  };
}

module.exports = {
  LEVELS, JOURNEY_SECONDS_AT_CALM, clamp, createSmoother, classify,
  createGame, tickGame, startGame, pauseGame, resetGame,
  createBlinkGate, summarize, levelForProgress,
};

window.BreathboundGame = module.exports;
