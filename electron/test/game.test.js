'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  LEVELS, createSmoother, classify, createGame, tickGame, startGame,
  pauseGame, createBlinkGate, summarize, levelForProgress,
} = require('../src/game');

test('smoother averages, caps outliers, ignores invalid samples', () => {
  const s = createSmoother(0.5);
  assert.equal(s.push(10), 10);
  assert.equal(s.push(12), 11);
  assert.equal(s.push(100), 11); // invalid > 60 ignored
  assert.equal(s.push(NaN), 11);
  const capped = s.push(30); // capped to 11+6=17, EMA -> 14
  assert.equal(capped, 14);
  s.reset();
  assert.equal(s.value, null);
});

test('classify respects band and storm threshold', () => {
  const level = LEVELS[0]; // band 6-12, storm >16
  assert.equal(classify(9, level), 'calm');
  assert.equal(classify(6, level), 'calm');
  assert.equal(classify(12, level), 'calm');
  assert.equal(classify(14, level), 'brisk');
  assert.equal(classify(20, level), 'storm');
  assert.equal(classify(4, level), 'slow');
  assert.equal(classify(null, level), 'no-signal');
});

test('calm breathing advances progress and score; journey completes', () => {
  const g = startGame(createGame());
  for (let i = 0; i < 120; i++) tickGame(g, { rate: 8, pulse: 70, signalOk: true }, 1);
  assert.equal(g.phase, 'complete');
  assert.equal(g.progress, 100);
  assert.ok(g.score > 0);
  assert.ok(g.calmSeconds >= 100);
  const s = summarize(g);
  assert.equal(s.completed, true);
  assert.equal(s.lastPulse, 70);
});

test('storm slows/reverses progress, signal loss pauses without penalty', () => {
  const g = startGame(createGame());
  for (let i = 0; i < 10; i++) tickGame(g, { rate: 8, signalOk: true }, 1);
  const afterCalm = g.progress;
  assert.ok(afterCalm > 0);
  for (let i = 0; i < 10; i++) tickGame(g, { rate: 22, signalOk: true }, 1);
  assert.equal(g.state, 'storm');
  assert.ok(g.progress < afterCalm);
  const beforeLoss = g.progress;
  for (let i = 0; i < 10; i++) tickGame(g, { rate: null, signalOk: false }, 1);
  assert.equal(g.state, 'no-signal');
  assert.equal(g.progress, beforeLoss);
});

test('pause stops ticking; levels advance with progress', () => {
  const g = startGame(createGame());
  tickGame(g, { rate: 8, signalOk: true }, 1);
  pauseGame(g);
  const p = g.progress;
  tickGame(g, { rate: 8, signalOk: true }, 5);
  assert.equal(g.progress, p);
  assert.equal(levelForProgress(0), 0);
  assert.equal(levelForProgress(40), 1);
  assert.equal(levelForProgress(80), 2);
  assert.equal(levelForProgress(100), 2);
});

test('blink gate needs a deliberate double blink and cools down', () => {
  const gate = createBlinkGate({ windowMs: 1200, cooldownMs: 4000 });
  assert.equal(gate.push(true, 0), false); // first blink
  assert.equal(gate.push(false, 200), false);
  assert.equal(gate.push(true, 800), true); // second within window -> fire
  assert.equal(gate.push(false, 1000), false);
  assert.equal(gate.push(true, 1500), false); // cooldown
  assert.equal(gate.push(false, 1700), false);
  assert.equal(gate.push(true, 6000), false); // new first blink after cooldown
  assert.equal(gate.push(false, 6200), false);
  assert.equal(gate.push(true, 6800), true);
});

test('dt is clamped so a stalled frame cannot teleport the orb', () => {
  const g = startGame(createGame());
  tickGame(g, { rate: 8, signalOk: true }, 60);
  assert.ok(g.progress <= 1.01);
});
