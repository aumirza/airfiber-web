# airfiber-web

Make and receive calls on a JioFiber or AirFiber voice line—both from a **web browser dialer** and from **code via a Twilio-style LAN Voice & Media Streams API** (plug in ElevenLabs, OpenAI Realtime, Deepgram, Pipecat, or your own app).

## Architecture (3-Container Monorepo)

Because Jio's IMS line allows **one active call at a time**, a single SIP gateway owns the Jio router connection and enforces a unified call lock across both browser tabs and programmatic API calls:

1. **`sip-gateway`** (`apps/sip-gateway`, port `8087`, host network):
   - Provisions temporary SIP credentials from the Jio router (`:8443`), runs the patched C++ PJSIP 2.17 helper (`native/sip_bridge.cpp`) with 16 kHz wideband PCM, DTMF send/receive, and instant `clear_audio` barge-in.
   - Enforces the global single-call lock (`ownerKind: "browser" | "api"`).
2. **`web-dialer`** (`apps/web-dialer`, port `8088`):
   - React + Nitro browser softphone with WebRTC audio (`@roamhq/wrtc` in Node 22).
   - Locks with a full-screen overlay whenever another tab **or** an API call is using the line.
3. **`voice-api`** (`apps/voice-api`, port `8089`, slim Bun-only image):
   - Twilio-style REST API (`/v1/line`, `/v1/calls`, `/v1/calls/:id/{hangup,dtmf,update,recording}`), fail-fast `409 Line Busy` when any browser or API call is active, inbound webhooks (`INBOUND_WEBHOOK_URL`), JSON call actions (`stream`, `play`, `gather`, `dtmf`, `pause`, `ring_browser`, `transfer_browser`, `reject`, `hangup`), and bidirectional Twilio-compatible Media Stream WebSockets (`pcm_16000` and `mulaw_8000`).
   - Persists call logs in SQLite (`bun:sqlite`) and optional stereo WAV recordings.

Shared protocol types, phone validation, and PCM/µ-law/WAV codecs live in `packages/protocol`.

## Quick Start (Docker Compose)

```sh
cp .env.example .env
# Set ROUTER_HOST, PUBLIC_IP, DEVICE_NAME, GATEWAY_SECRET, and optional INBOUND_WEBHOOK_URL
docker compose up --build -d
docker compose ps
```

- Browser dialer: `http://<PUBLIC_IP>:8088` (or `https://<PUBLIC_IP>:8443` with `docker compose --profile https up -d caddy`)
- Transactional Voice API: `http://<PUBLIC_IP>:8089/v1/line`

## Voice API Overview (LAN)

### Check Line Status
```sh
curl http://127.0.0.1:8089/v1/line
```

### Place an Outbound Call (Fail-Fast `409 Line Busy`)
```sh
curl -X POST http://127.0.0.1:8089/v1/calls \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: order-42' \
  -d '{
    "to": "+919876543210",
    "statusCallbackUrl": "http://192.168.29.50:3000/status",
    "actions": [
      { "action": "stream", "url": "ws://192.168.29.50:3000/stream", "encoding": "pcm_16000" }
    ]
  }'
```
Returns `201 Created` when dialing, or `409 Conflict` (`{ "code": "LINE_BUSY", "ownerKind": "browser" | "api" }`) if a call is already active.

### Using the Official Twilio SDK Drop-In

`voice-api` also implements Twilio's `/2010-04-01/Accounts/:accountSid/Calls.json` REST endpoints, Basic Auth (`AccountSid:API_TOKEN`), **TwiML XML** (`<Connect><Stream>`, `<Play>`, `<Gather>`, `<Pause>`, `<Reject>`, `<Hangup>`), and Twilio's Media Streams WebSocket protocol (`mulaw_8000` default for `<Stream>`, or `encoding="pcm_16000"`).

Pass a tiny `httpClient` rewrite to point `twilio-node` or `twilio-python` at your LAN host (see [`examples/twilio-node-client.ts`](./examples/twilio-node-client.ts) and [`examples/twilio-python-client.py`](./examples/twilio-python-client.py)):

```ts
import twilio from 'twilio'
import { LocalTwilioHttpClient } from './examples/twilio-node-client'

const client = twilio('AC_LOCAL', process.env.API_TOKEN || 'local', {
  httpClient: new LocalTwilioHttpClient('http://192.168.29.100:8089'),
})

const call = await client.calls.create({
  to: '+919876543210',
  from: '+911234567890',
  twiml: '<Response><Connect><Stream url="ws://192.168.29.100:3000/stream" /></Connect></Response>',
})
```

### Handle Incoming Calls via Webhook
Set `INBOUND_WEBHOOK_URL=http://192.168.29.50:3000/inbound`. On incoming PSTN calls, `voice-api` POSTs `{ event: "call.incoming", callId, from, to, direction }` (or Twilio form-encoded `CallSid`/`From`/`To` when `INBOUND_WEBHOOK_FORMAT=twilio`) and automatically accepts **either** JSON actions **or** TwiML XML (`<Response><Connect><Stream .../></Connect></Response>`).

See [`examples/echo-stream-server.ts`](./examples/echo-stream-server.ts) for a minimal runnable webhook + bidirectional Media Stream server.

## Develop Locally

```sh
bun install --frozen-lockfile
bun run build
bun run typecheck
bun test
```

## License and Attribution

`airfiber-web` uses the GPL-2.0-or-later license. The SIP implementation draws on the [jf-landline project](https://github.com/arnab8820/jf-landline) and PJSIP (GPL-2.0-or-later). Not affiliated with Reliance Jio.
