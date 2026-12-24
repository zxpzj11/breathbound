'use strict';
/**
 * Builds a Session wired to the real SmartSpectra Node SDK.
 * Shared by server.js (direct WebSocket) and agent.js (relay).
 * The SDK is loaded lazily so tests/help without the native library
 * still load; the API key only ever lives in Session memory.
 */
const path = require('path');
const { Session } = require('./session');

const SDK_DIR = process.env.SMARTSPECTRA_SDK_DIR
  || path.join(__dirname, '..', '..', 'breathbound', 'node_modules', '@smartspectra', 'node-sdk');

let sdkModule = null;
let decodeMetricsFn = null;
function loadSdk(log) {
  if (!sdkModule) {
    // Require by file path: the package "exports" map blocks subpath
    // requires via an absolute directory path.
    sdkModule = require(path.join(SDK_DIR, 'js', 'index.js'));
    decodeMetricsFn = require(path.join(SDK_DIR, 'js', 'messages', 'index.js')).decodeMetrics;
    if (log) log(`SmartSpectra SDK ${sdkModule.SmartSpectraSDK.version} loaded`);
  }
  return sdkModule;
}

function makeSession(send, log) {
  const sdk = loadSdk(log);
  return new Session({
    createSdk: (options) => new sdk.SmartSpectraSDK(options),
    decodeMetrics: (buf) => decodeMetricsFn(buf),
    constants: {
      breathingMetrics: [...sdk.breathingMetrics],
      PULSE_RATE: sdk.MetricType.PULSE_RATE,
      BLINKING: sdk.MetricType.BLINKING,
      PIXEL_FORMAT_RGBA: sdk.PixelFormat.kRGBA,
    },
    send,
    log: log || (() => {}),
    maxDurationMs: Number(process.env.MAX_SESSION_MS) || 10 * 60 * 1000,
    maxFps: 1000, // no gate: relay bursts, capture timestamps carry rate // relay delivers bursts; capture timestamps carry the true rate
  });
}

module.exports = { makeSession, loadSdk };
