# Breathbound — a breathing-powered focus game

Sail a light-orb through three sky gates using nothing but slow, steady
breathing. Breathbound reads your **breathing rate and chest movement**
from your webcam with the
[Presage SmartSpectra SDK](https://presagetech.com/docs/smartspectra-sdk/nodejs)
and turns a roughly 2-minute breathing reset into a game: stay inside
each gate's calm band and the orb glides forward and scores; breathe
much faster and storm winds push you back; lose the signal and progress
simply pauses — no penalty, no fail state.

Large text, high contrast, keyboard control, plain-language
signal-quality guidance, and an optional privacy mode that hides the
camera preview make it a hands-free-friendly wellbeing break for people
who sit at a desk all day.

**Demo video:** https://superme.work/breathbound-demo.mp4
(live breathing signal driving the game, privacy mode on — no face shown)

**Try the web version:** https://superme.work/breathbound.html?privacy=1
(requires your own Presage API key and a running web-stream agent, see below)

> **Not a medical device.** Breathbound is a game and general-wellness
> tool. SmartSpectra metrics are for general wellness/informational use,
> are not FDA-cleared, and Breathbound does not diagnose, treat, or
> monitor any condition. The calm bands are game targets, not medical
> advice. If breathing exercises make you dizzy or uncomfortable, stop
> and breathe normally.

## How it responds to human signals

| SmartSpectra signal | What it drives |
|---|---|
| Breathing rate (`breathing.rate`, smoothed, outlier-capped) | Core gameplay: inside the calm band the orb advances and scores; much faster raises storm winds; very slow drifts gently |
| Chest breathing trace (`breathing.upperTrace`) | Orb height, sample by sample — inhale lifts, exhale lowers |
| Pulse rate (`cardio.pulseRate`, Electron / full-metrics mode) | Live HUD readout |
| Blinking (`face.blinking`, optional, off by default) | Deliberate double-blink pauses/resumes hands-free |
| Validation status (`validationStatus`) | Plain-language guidance (light, framing, chest visibility, frame rate) |

## Two ways to run it

### 1. Electron desktop app (`electron/`)

For macOS Apple Silicon, Linux x64/arm64, Windows x64. Everything runs
locally on your machine.

Requirements: Node.js >= 20 (24 LTS recommended), a webcam, and a free
Presage API key from <https://physiology.presagetech.com/>.

```bash
cd electron
npm install
npm start
```

Paste your API key in the app (memory only), allow camera access, and
play. A clearly labelled simulated demo (`npm run demo`) previews the UI
without a camera or key; it is not a measurement.

### 2. Web-stream mode (`web-stream/`)

For machines the desktop SDK does not support (for example Intel Macs).
The browser captures frames and streams them to a small Node agent that
runs the SmartSpectra SDK with custom frame input
(`useCustomInput()` / `sendFrame()`) and returns metrics to the game
page. Frames travel over a Supabase Realtime channel identified by an
access token you choose.

```bash
cd web-stream
npm install
ACCESS_TOKEN=<your-token> npm run agent-supabase
```

Then serve `web-stream/site/` over HTTPS, open `breathbound.html`,
enter your Presage API key and the same access token, and start.
Add `?privacy=1` to hide the camera preview while measuring. The page
also shows a person-positioning guide overlay and a live status line
(frames sent, uplink, breathing value). If the SDK breathing rate is
intermittently unavailable, the client estimates the rate from the
chest trace so gameplay continues.

Notes from real testing: the SDK wants at least ~25 fps, so the client
sends 256×192 JPEG frames at 30 fps; the agent host needs a Vulkan
driver (on headless Linux, `mesa-vulkan-drivers` provides llvmpipe) and
enough CPU — a 4-core host sustained ~30 fps in our tests. The agent
defaults to breathing-only metrics for stability; set `FULL_METRICS=1`
to also request pulse and blinking.

## Consent and data handling

- Camera access starts only after you press Start, and stops when you
  press Stop or close the page/app.
- Electron mode: frames never leave your machine. The API key is kept
  in memory only.
- Web-stream mode: frames are sent over TLS to your own agent via
  Supabase Realtime, processed in memory, and never written to disk or
  stored. The API key is sent to the agent over the same channel and
  held in memory only for the session. Run the agent only on machines
  you control, and use a long random access token.
- SDK telemetry is off by default in this app (opt-in only).
- No accounts, no tracking, no data sale. Session results stay local.

## Tests

```bash
cd electron && npm test     # game logic
cd web-stream && npm test   # frame pipeline, session, relay protocol
```

## License

MIT — see `electron/LICENSE`.
