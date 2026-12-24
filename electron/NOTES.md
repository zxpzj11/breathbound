# Breathbound — API facts checked 2026-12-23

Sources (official):
- Node/Electron guide: https://presagetech.com/docs/smartspectra-sdk/nodejs
- Metrics guide: https://presagetech.com/docs/smartspectra-sdk/nodejs/metrics
- Electron quickstart: https://github.com/Presage-Security/SmartSpectra/tree/main/nodejs/samples/electron-quickstart
- Installed package `@smartspectra/node-sdk` version 3.5.0; its bundled
  `js/index.d.ts`, `js/renderer/index.d.ts`, and
  `js/messages/generated.d.ts` were read locally after `npm install`.

## Verified API surface used

- Electron path: main process `bindSmartSpectraIpc(win)` from
  `@smartspectra/node-sdk/main`; preload requires
  `@smartspectra/node-sdk/preload`; renderer constructs
  `SmartSpectraSDK` from `@smartspectra/node-sdk/renderer`.
- Renderer constructor options: `apiKey`, `requestedMetrics`,
  `enableAccumulatedOutput`, `logLevel`, `enableTelemetry`
  (defaults true; `false` opts out), plus renderer-only `sendTimeoutMs`.
- Renderer events: `streamAvailable(stream)`,
  `processingStatus(status)`, `validationStatus(code, timestampUs, hint)`,
  `metrics(buf, timestampUs)`, `error(code, message, retryable)`.
- Renderer methods: `start()` / `stop()` / `reset()` return promises;
  `destroy()` is synchronous/idempotent. `requestedMetrics` is fixed at
  construction, so changing metrics means destroy + rebuild.
- CSP must allow `worker-src 'self' blob:`.
- Camera permission: grant only `media` + video-only + bundled `file://`
  page (pattern from the official quickstart main.js).
- Bundles verified at runtime: `breathingMetrics = [0,1,2]`
  (CHEST_BREATHING, ABDOMEN_BREATHING, BREATHING_RATE),
  `cardioMetrics = [15,16,17]` (PULSE_RATE, ARTERIAL_PRESSURE_TRACE, HRV),
  `faceMetrics = [11,12,13,14]` (FACE_LANDMARKS, BLINKING, TALKING,
  EXPRESSIONS). `MetricType.PULSE_RATE = 15`, `MetricType.BLINKING = 12`.
- Breathbound requests `[...breathingMetrics, MetricType.PULSE_RATE,
  MetricType.BLINKING]` — deliberately not the full cardio bundle, because
  the quickstart troubleshooting notes arterial pressure trace can require
  a cardio-enabled key. If start fails with `kMetricNotAuthorized` (13),
  the app retries with fewer metrics and tells the user.
- Unavailable metrics (requesting them fails start with
  `kConfigurationFailed`): BREATHING_AMPLITUDE, APNEA,
  RESPIRATORY_LINE_LENGTH, BASELINE, INHALE_EXHALE_RATIO. Not requested.
- Decode: `decodeMetrics(buf)` from `@smartspectra/node-sdk/messages`
  (renderer-safe). Each `metrics` event is a windowed slice of new samples.
- Fields used (from metrics guide + generated types):
  - `metrics.breathing.rate[]` — MeasurementWithConfidence
    `{value, stable, confidence 0..100, timestamp µs}`; `stable` means
    confidence >= 45 per the generated type comment.
  - `metrics.breathing.upperTrace[]` / `lowerTrace[]` — Measurement
    `{value, stable, timestamp}` chest/abdomen movement trace.
  - `metrics.cardio.pulseRate[]` — MeasurementWithConfidence.
  - `metrics.face.blinking[]` — DetectionStatus
    `{detected, stable, timestamp}`.
  - `metrics.face.expression[]` — `{stable, timestamp, scores:[{type,
    confidence}]}`; ExpressionType HAPPY=5 etc. (Not requested in v0.1 to
    keep the metric surface minimal; blink + breathing + pulse suffice.)
- ValidationCode values used for signal-quality hints: kOk=0,
  kNoFaceFound=1, kMultipleFacesFound=2, kFaceNotCentered=3, kTooDark=5,
  kTooBright=6, kChestNotVisible=7, kCameraTuning=10,
  kFrameRateTooLow=11, kExcessiveMotion=12, kFaceTooClose=13,
  kFaceTooFar=14, kFaceTooHigh=15, kFaceTooLow=16, kFaceNotForward=17.
- ProcessingStatus: kUninitialized=0, kIdle=1, kStarting=2, kRunning=3,
  kStopping=4, kError=5.
- SmartSpectraErrorCode: kAuthenticationFailed=2, kConfigurationFailed=3,
  kCreditExhausted=4, kNetworkError=5, kServerError=6,
  kInputUnavailable=7, kMetricNotAuthorized=13,
  kSustainedLowFrameRate=14.
- Telemetry: `enableTelemetry` defaults to true; setting `false` opts out
  of session summaries/readiness reports. Docs say reports never include
  raw frames or measured vitals, but may contain free text, paths and
  platform context and can be correlated with the authenticated account.
  Breathbound defaults telemetry OFF and only enables it if the user
  ticks the opt-in box on the consent screen.
- Platforms: darwin-arm64, linux-x64/arm64 (glibc >= 2.35), win32-x64.
  Node >= 20, Electron >= 28. `npm install` downloads every platform's
  native runtime (a few hundred MB) — expected.
- Packaged builds: native runtime must ship as extraResources at
  `resources/smartspectra/` (outside asar) and main sets
  `SMARTSPECTRA_CAPI_PATH` before requiring the binding; macOS needs
  camera entitlement + `disable-library-validation` (quickstart pattern).

## Not verified locally (no API key / no camera in this environment)

- Real metric values, latency, blink-detection reliability, pulse
  authorization on a free key, Electron GUI launch. All must be checked
  by the user on their Mac with their own key before recording the demo.
