'use strict';
/**
 * Frame pipeline: JPEG bytes from the browser -> RGBA raw frame for
 * SmartSpectraSDK.sendFrame(buffer, width, height, stride,
 * PixelFormat.kRGBA, timestampUs). Signatures verified against the
 * installed @smartspectra/node-sdk 3.5.0 js/index.d.ts.
 */
const jpeg = require('jpeg-js');

const MAX_FRAME_BYTES = 512 * 1024;
const MAX_WIDTH = 1280;
const MAX_HEIGHT = 960;

/** Decode one JPEG frame. Throws on invalid/oversized input. */
function decodeJpegFrame(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) throw new Error('empty frame');
  if (buf.length > MAX_FRAME_BYTES) throw new Error('frame too large');
  // SOI marker check so random binary is rejected before the decoder.
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('not a JPEG frame');
  const decoded = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true });
  if (!decoded || !decoded.width || !decoded.height) throw new Error('JPEG decode failed');
  if (decoded.width > MAX_WIDTH || decoded.height > MAX_HEIGHT) {
    throw new Error(`frame dimensions ${decoded.width}x${decoded.height} exceed limit`);
  }
  const expected = decoded.width * decoded.height * 4;
  if (decoded.data.length !== expected) throw new Error('decoded frame size mismatch');
  return {
    buffer: Buffer.from(decoded.data.buffer, decoded.data.byteOffset, expected),
    width: decoded.width,
    height: decoded.height,
    stride: decoded.width * 4, // RGBA rows are tightly packed
  };
}

/**
 * Strictly increasing microsecond timestamps. Uses a monotonic clock;
 * if two frames land in the same microsecond (or the clock steps back),
 * the timestamp is bumped by 1us so sendFrame never sees a
 * kNonMonotonicTimestamp (10) condition from us.
 */
function createTimestampSource(nowUs) {
  const clock = nowUs || (() => Math.floor(Number(process.hrtime.bigint()) / 1000));
  let last = 0;
  return {
    next(explicitUs) {
      // Prefer the client's capture timestamp: frames arrive in bursts
      // over the relay, so arrival times cluster and the SDK reads a
      // falsely low frame rate. Capture times are evenly spaced.
      let ts = Number.isFinite(explicitUs) && explicitUs > 0 ? Math.floor(explicitUs) : clock();
      if (ts <= last) ts = last + 1000; // keep strictly increasing (1ms step)
      last = ts;
      return ts;
    },
    get last() { return last; },
  };
}

/**
 * Push one JPEG frame into an SDK-like object (real SmartSpectraSDK or a
 * test double with the same sendFrame signature).
 * pixelFormatRgba is PixelFormat.kRGBA from the SDK (2 in 3.5.0), passed
 * in so this module stays SDK-agnostic and unit-testable.
 */
function pushJpegFrame(sdk, jpegBuffer, timestamps, pixelFormatRgba, explicitTsUs) {
  const frame = decodeJpegFrame(jpegBuffer);
  const timestampUs = timestamps.next(explicitTsUs);
  const accepted = sdk.sendFrame(
    frame.buffer, frame.width, frame.height, frame.stride,
    pixelFormatRgba, timestampUs,
  );
  return { accepted: accepted !== false, width: frame.width, height: frame.height, timestampUs };
}

/** Extract the small JSON-able summary the browser game needs. */
function summarizeMetrics(metrics) {
  const last = (arr) => (Array.isArray(arr) && arr.length ? arr[arr.length - 1] : null);
  const rate = last(metrics && metrics.breathing && metrics.breathing.rate);
  const trace = last(metrics && metrics.breathing && metrics.breathing.upperTrace);
  const pulse = last(metrics && metrics.cardio && metrics.cardio.pulseRate);
  const blink = last(metrics && metrics.face && metrics.face.blinking);
  return {
    rate: rate && Number.isFinite(rate.value) ? rate.value : null,
    rateStable: rate ? rate.stable !== false : null,
    confidence: rate && Number.isFinite(rate.confidence) ? rate.confidence : null,
    trace: trace && Number.isFinite(trace.value) ? trace.value : null,
    pulse: pulse && Number.isFinite(pulse.value) ? pulse.value : null,
    pulseStable: pulse ? pulse.stable !== false : null,
    blinkDetected: blink ? Boolean(blink.detected) : null,
    blinkStable: blink ? blink.stable !== false : null,
  };
}

module.exports = {
  MAX_FRAME_BYTES, MAX_WIDTH, MAX_HEIGHT,
  decodeJpegFrame, createTimestampSource, pushJpegFrame, summarizeMetrics,
};
