# Breathbound web-stream prototype

Frame-streaming variant of Breathbound for machines where the
SmartSpectra SDK cannot run locally (e.g. Intel Mac: the Node SDK
supports macOS arm64 / Windows x64 / Linux x64+arm64 only).

```
Browser (any machine)                Linux x64 server (this VM)
getUserMedia camera                  Node server (server.js)
  -> canvas 640x480                    WebSocket /stream
  -> JPEG q0.7 @ 15fps  --binary-->    jpeg-js decode -> RGBA
  -> backpressure skip                 SmartSpectraSDK.useCustomInput()
  <- metrics/validation JSON --        sendFrame(rgba,w,h,stride,
  game UI (breathbound/src/game.js)      PixelFormat.kRGBA, timestampUs)
```

SDK signatures verified against the installed
`@smartspectra/node-sdk` 3.5.0 `js/index.d.ts` (`useCustomInput`,
`sendFrame`, events, `SmartSpectraErrorCode.kMetricNotAuthorized = 13`,
`PixelFormat.kRGBA = 2`, `breathingMetrics = [0,1,2]`,
`MetricType.PULSE_RATE = 15`, `MetricType.BLINKING = 12`).
Metrics decoding uses `@smartspectra/node-sdk/messages` `decodeMetrics`,
same fields as the Electron app (`breathing.rate`, `breathing.upperTrace`,
`cardio.pulseRate`, `face.blinking`).

## Run (local only)

```bash
cd web-stream
npm install
ACCESS_TOKEN=<pick-a-secret> npm start   # http://127.0.0.1:8787
```

Env: `PORT`, `HOST` (default `127.0.0.1`), `ACCESS_TOKEN`,
`SMARTSPECTRA_SDK_DIR` (default `../breathbound/node_modules/@smartspectra/node-sdk`),
`MAX_SESSION_MS` (default 10 min credit guard).

## Privacy / safety design

- Consent screen states plainly that camera frames are sent to the
  server for in-memory measurement and are not stored.
- API key: sent once over the WebSocket, held in server memory only,
  never logged/stored/echoed, forgotten on stop/disconnect/timeout.
- Frames: decoded in memory, pushed to the SDK, never written to disk.
- Single active session; second `start` is rejected.
- Limits: 512 KB max frame, 1280x960 max dimensions, 30 fps server-side
  cap, 10-minute session cap. Client skips frames when the socket
  backlog exceeds 256 KB (bounded latency instead of queueing).
- SDK telemetry off unless the user opts in on the consent screen.
- Metric degradation: breathing+pulse+blink -> breathing+pulse ->
  breathing, on error code 13, with a user-visible note.

## Bandwidth / fps choices

640x480 JPEG q0.7 at 15 fps. Synthetic photo-like frames measured
17-44 KB (low/moderate noise), i.e. roughly 2-5.5 Mbps uplink at
15 fps; real webcam scenes should land in that range but this is
unverified with a real camera. 15 fps is above the SDK's low-frame-rate
validation threshold in principle; whether it sustains reliable
pulse (rPPG) through JPEG compression is unverified. If pulse is
unstable, try 20-30 fps / higher quality / 854x480 before blaming the
architecture; breathing (chest motion) is expected to be robust.

## Relay version (VM has no inbound — current path)

The VM cannot accept inbound connections or tunnels, so the browser
and the VM both connect outbound to a Cloudflare Worker relay:

```
Browser (Intel Mac)                Cloudflare Worker + Durable Object
  page from superme.work (site/breathbound.html, via Cloudflare Pages)
  frames/control    --- wss ---->   /client?token=ACCESS --+
                                                            +-- RelayRoom
VM agent (agent.js) --- wss ---->   /agent?token=ACCESS  --+   (1 DO instance)
  SDK session (lib/session.js)      forwards binary frames client->agent,
  metrics JSON      <--- wss -----  text metrics agent->client, stores nothing
```

- `worker/relay-worker.js` — relay only, no embedded assets;
  `node build-worker.js` injects the token from `.access-token` (or
  `ACCESS_TOKEN` env) into `dist/relay-worker.small.js` (6,544 bytes,
  mode 0600, gitignored, contains the token — never commit/share it;
  small enough to paste into the dashboard editor).
- Client page: copy `site/breathbound.html`, `site/breathbound.js`,
  `site/breathbound-game.js` into the superme.work Pages source and
  deploy; the page connects to
  `wss://breathbound-relay.zxpzj11.workers.dev/client?token=...`.
- Deploy: create a Worker named `breathbound-relay` in the Cloudflare
  dashboard, paste `dist/relay-worker.small.js`, then add the Durable
  Object binding (Settings/Bindings tab:
  variable name `RELAY`, class `RelayRoom`, SQLite-backed namespace;
  if the dashboard cannot create the namespace for a pasted script,
  deploy once with `npx wrangler deploy` from `worker/` — see
  `worker/wrangler.toml`, which declares the binding and the
  `new_sqlite_classes` migration). Result: `https://<name>.<account>.workers.dev`.
- Start the agent once the URL is known:
  `RELAY_URL=https://<name>.<account>.workers.dev node agent.js`
  (token read from `.access-token`; `https_proxy` honored for the
  outbound wss). Agent auto-reconnects with backoff.
- Verify `https://breathbound-relay.zxpzj11.workers.dev/healthz`
  returns {"ok":true,"relay":true}. User opens
  https://superme.work/breathbound.html, enters API key + access token,
  consents (copy discloses Cloudflare relay transit), starts.

Relay semantics: single client + single agent (a fresh connection
replaces the previous socket for that role), either side disconnecting
notifies the peer (agent drops the SDK session on client disconnect),
app-level ping/pong keepalive, token checked on both WebSocket
endpoints (401 otherwise). The page itself is public; the token gates
the sockets. Rotate the token by changing `.access-token`, rebuilding,
and redeploying.

### No-Durable-Object variant (dashboard paste-deploy)

The dashboard cannot create a Durable Object namespace for a pasted
script, and wrangler OAuth from this VM fails (proxy blocks the token
endpoint), so `worker/relay-worker-nodo.js` is the fallback:
`node build-worker.js` also emits `dist/worker-nodo.js` (<8 KB, token
injected, mode 0600) which needs **no bindings** — paste it into the
`breathbound-relay` Worker editor and deploy. Same protocol
(`/healthz`, `/client` + `/agent` token gate, relay notifications,
ping/pong, binary/text forwarding, role replacement), but the
client/agent slots are module globals in one Worker isolate.

**Same-isolate assumption:** Cloudflare may route the browser and
agent WebSocket upgrades to different isolates (different colos or
eviction); then each side sees `peerOnline:false` / `agent-offline`
and no frames flow. If that happens, retry: refresh the client page
and/or restart the agent until both land in the same isolate
(client shows the agent online). Once paired in one isolate, a
session behaves like the DO version; an isolate eviction mid-session
drops both sockets and the agent reconnects on its own.

## Known environment note

`mesa-vulkan-drivers` (llvmpipe software Vulkan) is **not installed**
on this VM (checked via dpkg; no `/usr/share/vulkan/icd.d`). A public
participant write-up reported face/blink/cardio models silently
producing no output in a GPU-less cloud environment until it was
installed; breathing was unaffected. If the first real session shows
breathing but zero pulse/blink, install it (`sudo apt install
mesa-vulkan-drivers`) before debugging code. Not installed here
because that needs explicit approval.

## Verified vs unverified

Verified locally (no real key, no camera): syntax checks, 19 unit/
integration tests with a mock SDK (JPEG decode -> sendFrame argument
shape, monotonic timestamps, metric degradation, cleanup on
disconnect, WebSocket round-trip, game-logic reuse, RelayRoom and
no-DO worker forwarding/replacement/disconnect-notify with mock
sockets, worker token gate, agent session + reconnect against a local
mock relay, small/no-DO worker build/size/syntax, client ws URL),
static serving, `/healthz`.

Needs real key + camera: SDK start/auth on this VM, actual metric
values and latency at 15 fps JPEG, pulse/blink authorization on the
free key, validation behavior, credit consumption rate.

## Supabase Realtime relay (current)

The Cloudflare relay's isolate-local slots cannot pair browser and VM
sockets landing in different colos, so the hosted page now uses
Supabase Realtime broadcast: channel `breathbound-<accessToken>`,
events `ctl` (client control), `frame` (base64 JPEG), `msg` (session
JSON back), presence roles `client`/`agent`.

- Agent: `node agent-supabase.js` (token from `.access-token` or
  `ACCESS_TOKEN`; proxy via `https_proxy`; project URL/publishable key
  overridable via `SUPABASE_URL` / `SUPABASE_PUBLISHABLE_KEY`).
- Client: `site/breathbound.js` loads supabase-js from jsDelivr ESM,
  joins the same channel with the entered access token.
