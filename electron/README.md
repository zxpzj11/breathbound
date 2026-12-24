# Breathbound — a breathing-powered focus game

Sail a light-orb through three sky gates using nothing but slow, steady
breathing. Breathbound reads your **breathing rate, chest movement, pulse
rate, and (optionally) blinks** from your webcam with the
[Presage SmartSpectra SDK](https://presagetech.com/docs/smartspectra-sdk/nodejs),
turns a roughly 2-minute breathing reset into a game with gates, storm
winds, and a score — and doubles as an accessible, hands-free-friendly
wellbeing break for people who sit at a desk all day.

> **Not a medical device.** Breathbound is a game and general-wellness
> tool. SmartSpectra metrics are for general wellness/informational use,
> are not FDA-cleared, and Breathbound does not diagnose, treat, or
> monitor any condition. The calm bands are game targets, not medical
> advice. If breathing exercises make you dizzy or uncomfortable, stop
> and breathe normally.

## How it responds to human signals

| SmartSpectra signal | What it drives |
|---|---|
| Breathing rate (`breathing.rate`, smoothed, outlier-capped) | Core gameplay: inside the gate's calm band the orb advances and scores; much faster raises storm winds that slow/reverse progress; very slow drifts gently |
| Chest breathing trace (`breathing.upperTrace`) | Orb height, sample by sample — inhale lifts, exhale lowers |
| Pulse rate (`cardio.pulseRate`) | Live HUD readout and session summary |
| Blinking (`face.blinking`, optional, off by default) | Deliberate double-blink pauses/resumes hands-free (experimental; verify with your camera) |
| Validation status (`validationStatus`) | Plain-language signal-quality guidance (light, framing, chest visibility); signal loss pauses progress with no penalty |

Requested metrics: `[...breathingMetrics, MetricType.PULSE_RATE,
MetricType.BLINKING]`. If your API key is not authorized for pulse/blink,
the app automatically retries with fewer metrics and tells you — breathing
(the core signal) still works.

## Setup

Requirements: Node.js >= 20 (24 LTS recommended), a webcam, and a free
Presage API key from <https://physiology.presagetech.com/>.
Supported platforms: macOS Apple Silicon, Linux x64/arm64 (glibc 2.35+),
Windows x64.

```bash
npm install   # downloads @smartspectra/node-sdk + per-platform native
              # runtimes (a few hundred MB total — expected)
npm start     # bundles the renderer with esbuild, launches Electron
```

`npm install` pulls every platform's native runtime package; only the one
matching your machine is loaded. There is no install script.

### API key (never commit it)

Either set it in your shell:

```bash
SMARTSPECTRA_API_KEY=your_key_here npm start
```

or paste it into the app's **Presage API key** field and click
*Save key locally* (stored only in the OS user-data folder, mode `0600`,
erasable with *Delete my local data*). `.env` files are git-ignored;
`.env.example` contains no real key.

### Demo mode (simulated)

```bash
npm run demo
```

Runs the full game UI on a clearly labelled simulated signal — no camera,
no key. **Demo mode is for previewing the UI only; it is not a
measurement and must not be presented as one.**

## How to play

1. Read the consent screen, tick consent, add your API key, press
   **Start journey**. Your OS camera indicator shows while measuring.
2. Sit facing the camera with your chest visible and decent light. The
   signal line tells you what to fix (too dark, chest not visible, …).
3. Keep your breathing rate in each gate's calm band
   (Gate 1: 6–12, Gate 2: 5.5–11, Gate 3: 5–10 breaths/min).
   Steady breathing advances the orb and scores; breathing much faster
   raises storm winds; losing the signal pauses progress, no penalty.
4. Finish all three gates (~2 minutes). There is no fail state — stop
   any time with **Stop camera**.

## Accessibility

- Large-text toggle, high-contrast UI, status conveyed in text (not
  color-only), `aria-live` HUD/message regions.
- Full keyboard control; **Space** pauses/resumes during play.
- Optional hands-free double-blink pause (off by default).
- Respects the OS reduced-motion setting; no precise mouse control is
  needed during play; no time pressure or fail state.

## Consent and data handling

- **Camera consent first:** the camera only turns on after you tick the
  consent box and press Start. The OS permission prompt/indicator still
  apply; the app grants camera access only to its own bundled page,
  video-only (no microphone).
- **No video recording or storage.** Breathbound never saves frames or
  video. Live metric values exist in memory during the session; the
  end-of-session summary is shown locally and not persisted.
- **Local storage:** only your settings and, if you choose to save it,
  your API key, in the OS user-data folder. *Delete my local data*
  erases both. Nothing is shared with third parties by the app itself.
- **Network / SDK telemetry:** the SmartSpectra SDK authenticates your
  API key with Presage. SDK telemetry (`enableTelemetry`) is **off by
  default in Breathbound**; it is only enabled if you tick the opt-in on
  the consent screen. Per Presage documentation, telemetry reports are
  aggregate session diagnostics that never include raw frames or measured
  vitals, but may contain free text, paths, and platform context and can
  be correlated with your authenticated account.
- **AI services:** Breathbound does not send your data to any LLM/AI
  service and does not use the SDK's insight feature. (The app itself
  was built with AI assistance — see the DEV submission post.)

## Development

```bash
npm test    # game-logic unit tests (node:test)
npm run check
npm run build
npm run dist:mac   # or dist:win / dist:linux (electron-builder)
```

Architecture: Electron main (`src/main.js`) binds the SmartSpectra IPC
channel; `src/preload.js` loads the SDK preload bridge plus a narrow
settings bridge; the renderer (`src/renderer.js`, bundled by esbuild)
constructs the renderer-side `SmartSpectraSDK`, decodes `metrics` events
with `decodeMetrics` from `@smartspectra/node-sdk/messages`, and feeds
smoothed signals into pure game logic (`src/game.js`, unit-tested).
API facts and sources are recorded in `NOTES.md`.

The Electron wiring pattern (IPC binding, SDK preload, camera-only
permission grant, packaged native-runtime layout, macOS entitlements)
follows Presage's official electron-quickstart sample:
<https://github.com/Presage-Security/SmartSpectra/tree/main/nodejs/samples/electron-quickstart>
(sample code is LicenseRef-Proprietary per its file headers; Breathbound's
own code is MIT — see `LICENSE`. The SmartSpectra SDK itself is
proprietary Presage software under its own license.)

## Known limitations

- Requires a Presage API key and a supported platform (above); Intel
  Macs are not supported by the Node SDK.
- Pulse/blink availability depends on your key's metric authorization;
  the app degrades to breathing-only and says so.
- Double-blink pause is experimental and camera/lighting dependent;
  keyboard/buttons are the reliable controls.
- Breathing-rate estimates need a stable signal (light, framing, still
  torso); the game pauses rather than penalizing signal loss.
- Not tested as a medical or fitness measurement; values are
  informational only.
