'use strict';
/**
 * One measurement session: owns a SmartSpectraSDK instance fed by
 * browser JPEG frames via useCustomInput()/sendFrame().
 *
 * The SDK factory is injectable so tests can substitute a fake with the
 * same surface (constructor options, on(), useCustomInput(), start(),
 * sendFrame(), stop(), destroy()). The real factory lives in server.js.
 *
 * Privacy: the API key exists only in this object's memory for the
 * session lifetime. It is never logged, stored, or echoed back.
 * Frames are decoded and pushed to the SDK, never written to disk.
 */
const { createTimestampSource, pushJpegFrame, summarizeMetrics } = require('./frame-pipeline');

const ERR_METRIC_NOT_AUTHORIZED = 13; // SmartSpectraErrorCode.kMetricNotAuthorized

class Session {
  /**
   * deps: {
   *   createSdk(options) -> sdk instance,
   *   decodeMetrics(buf) -> object,
   *   constants: { breathingMetrics:number[], PULSE_RATE:number,
   *                BLINKING:number, PIXEL_FORMAT_RGBA:number },
   *   send(obj) -> void,          // JSON message to the browser
   *   log(msg) -> void,           // key-free operational log
   *   maxDurationMs?: number,     // hard session cap (credit guard)
   *   maxFps?: number,            // drop frames above this rate
   * }
   */
  constructor(deps) {
    this.deps = deps;
    this.sdk = null;
    this.apiKey = null;
    this.timestamps = createTimestampSource();
    this.startedAt = null;
    this.framesAccepted = 0;
    this.framesDropped = 0;
    this.dropGate = 0; this.dropSdk = 0; this.dropError = 0;
    this.lastFrameAtMs = 0;
    this.timer = null;
    this.statsTimer = null;
    this.metricsEvents = 0;
    this.lastValidation = null;
    this.closed = false;
  }

  get running() { return this.sdk !== null; }

  metricAttempts() {
    const c = this.deps.constants;
    // Breathing-only by default: pulse/blink models need Vulkan inference
    // and overwhelm the 2-core software-rendered agent host, causing the
    // SDK to reject most frames. FULL_METRICS=1 restores the full set.
    if (process.env.FULL_METRICS === '1') {
      return [
        { label: 'breathing+pulse+blink', metrics: [...c.breathingMetrics, c.PULSE_RATE, c.BLINKING] },
        { label: 'breathing+pulse', metrics: [...c.breathingMetrics, c.PULSE_RATE] },
        { label: 'breathing', metrics: [...c.breathingMetrics] },
      ];
    }
    return [{ label: 'breathing', metrics: [...c.breathingMetrics] }];
  }

  /**
   * Start with graceful degradation: if the key is not authorized for
   * pulse/blink (error code 13), rebuild with fewer metrics so the core
   * breathing signal still works. Any other error aborts.
   */
  start(apiKey, { telemetry = false } = {}) {
    if (this.running) throw new Error('session already running');
    if (!apiKey || typeof apiKey !== 'string' || apiKey.trim().length < 8) {
      throw new Error('missing API key');
    }
    this.apiKey = apiKey.trim();
    const attempts = this.metricAttempts();
    let lastError = null;
    for (let i = 0; i < attempts.length; i++) {
      let sdk = null;
      try {
        sdk = this.deps.createSdk({
          apiKey: this.apiKey,
          requestedMetrics: attempts[i].metrics,
          enableAccumulatedOutput: false,
          enableTelemetry: telemetry === true, // off unless user opted in
        });
        this.wireEvents(sdk);
        sdk.useCustomInput();
        sdk.start(); // headless SDK: synchronous, throws {code} on failure
        this.sdk = sdk;
        this.startedAt = Date.now();
        this.armTimeout();
        this.statsTimer = setInterval(() => {
          this.deps.log(`stats ${JSON.stringify(this.stats())} metricsEvents=${this.metricsEvents} lastValidation=${this.lastValidation} lastSummary=${JSON.stringify(this.lastSummary || null)}`);
        }, 10000);
        if (this.statsTimer.unref) this.statsTimer.unref();
        this.deps.log(`session started (${attempts[i].label})`);
        this.deps.send({ type: 'started', metrics: attempts[i].label, degraded: i > 0 });
        return attempts[i].label;
      } catch (err) {
        lastError = err;
        if (sdk) { try { sdk.destroy(); } catch { /* noop */ } }
        if (!err || err.code !== ERR_METRIC_NOT_AUTHORIZED) break;
        this.deps.log(`metric set ${attempts[i].label} not authorized; degrading`);
      }
    }
    this.apiKey = null;
    const code = lastError && lastError.code;
    this.deps.send({
      type: 'error',
      code: Number.isFinite(code) ? code : null,
      message: (lastError && lastError.message) || 'Could not start measurement.',
    });
    throw lastError || new Error('Could not start measurement.');
  }

  wireEvents(sdk) {
    sdk.on('metrics', (buf) => {
      this.metricsEvents++;
      try {
        const decoded = this.deps.decodeMetrics(buf);
        if (decoded && !Buffer.isBuffer(decoded)) {
          const summary = summarizeMetrics(decoded);
          this.lastSummary = summary;
          this.deps.send({ type: 'metrics', ...summary });
        }
      } catch (err) {
        this.deps.log(`metrics decode failed: ${err.message}`);
      }
    });
    sdk.on('validationStatus', (code, _ts, hint) => {
      if (code !== this.lastValidation) {
        this.lastValidation = code;
        this.deps.log(`validation code=${code} hint=${hint || ''}`);
      }
      this.deps.send({ type: 'validation', code, hint: hint || '' });
    });
    sdk.on('processingStatus', (status) => {
      this.deps.send({ type: 'status', status });
    });
    sdk.on('error', (code, message, retryable) => {
      this.deps.send({ type: 'error', code, message: String(message || ''), retryable: Boolean(retryable) });
    });
  }

  armTimeout() {
    const max = this.deps.maxDurationMs || 10 * 60 * 1000;
    this.timer = setTimeout(() => {
      this.deps.send({ type: 'error', code: null, message: 'Session time limit reached; measurement stopped.' });
      this.stop('timeout');
    }, max);
    if (this.timer.unref) this.timer.unref();
  }

  /** Accept one binary JPEG frame from the browser. */
  pushFrame(jpegBuffer, clientTsMs) {
    if (!this.running || this.closed) { this.framesDropped++; return false; }
    const maxFps = this.deps.maxFps || 30;
    const now = Date.now();
    if (now - this.lastFrameAtMs < 1000 / maxFps) { this.framesDropped++; this.dropGate++; return false; }
    this.lastFrameAtMs = now;
    try {
      const explicitTsUs = Number.isFinite(clientTsMs) && clientTsMs > 0
        ? clientTsMs * 1000 : undefined;
      const result = pushJpegFrame(
        this.sdk, jpegBuffer, this.timestamps, this.deps.constants.PIXEL_FORMAT_RGBA,
        explicitTsUs,
      );
      if (result.accepted) this.framesAccepted++; else { this.framesDropped++; this.dropSdk++; }
      return result.accepted;
    } catch (err) {
      this.framesDropped++; this.dropError++;
      // Bad frames are dropped, not fatal; tell the client once in a while.
      if (this.framesDropped % 50 === 1) {
        this.deps.send({ type: 'frameError', message: err.message });
      }
      return false;
    }
  }

  stats() {
    const seconds = this.startedAt ? (Date.now() - this.startedAt) / 1000 : 0;
    return {
      running: this.running,
      framesAccepted: this.framesAccepted,
      framesDropped: this.framesDropped,
      dropGate: this.dropGate, dropSdk: this.dropSdk, dropError: this.dropError,
      seconds: Math.round(seconds),
      fps: seconds > 0 ? Math.round((this.framesAccepted / seconds) * 10) / 10 : 0,
    };
  }

  /** Stop + destroy the SDK, forget the key. Idempotent. */
  async stop(reason = 'client') {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = null; }
    const sdk = this.sdk;
    this.sdk = null;
    this.apiKey = null;
    if (sdk) {
      try { sdk.stop(); } catch { /* noop */ }
      try { await sdk.destroy(); } catch { /* noop */ }
      this.deps.log(`session stopped (${reason}); ${JSON.stringify(this.stats())}`);
      this.deps.send({ type: 'stopped', reason });
    }
  }

  async close() {
    this.closed = true;
    await this.stop('disconnect');
  }
}

module.exports = { Session, ERR_METRIC_NOT_AUTHORIZED };
