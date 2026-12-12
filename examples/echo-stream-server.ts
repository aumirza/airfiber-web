/**
 * Minimal LAN example showing how any external app (ElevenLabs ConvAI bridge, OpenAI Realtime,
 * custom TTS/STT, etc.) handles incoming calls and bidirectional Media Streams from `voice-api`.
 *
 * Run with:
 *   bun run examples/echo-stream-server.ts
 *
 * Then point INBOUND_WEBHOOK_URL=http://127.0.0.1:3000/inbound
 * or POST http://127.0.0.1:8089/v1/calls with:
 *   { "to": "+919876543210", "actions": [{ "action": "stream", "url": "ws://127.0.0.1:3000/stream", "encoding": "pcm_16000" }] }
 */
import type { MediaStreamIncomingMessage, MediaStreamOutgoingMessage } from '@airfiber/protocol'

const port = Number(process.env.EXAMPLE_PORT || 3000)

Bun.serve({
  port,
  fetch(req, server) {
    const url = new URL(req.url)
    if (url.pathname === '/stream') {
      if (server.upgrade(req)) return undefined
      return new Response('WebSocket upgrade required', { status: 426 })
    }
    if (req.method === 'POST' && url.pathname === '/inbound') {
      // Respond with Twilio-style JSON actions: connect a bidirectional 16 kHz PCM stream
      return Response.json([
        {
          action: 'stream',
          url: `ws://127.0.0.1:${port}/stream`,
          encoding: 'pcm_16000',
          parameters: { mode: 'echo' },
        },
      ])
    }
    return new Response('Not found', { status: 404 })
  },
  websocket: {
    message(ws, raw) {
      if (typeof raw !== 'string') return
      const msg = JSON.parse(raw) as MediaStreamOutgoingMessage
      if (msg.event === 'start') {
        console.info(`[example] Stream started for call ${msg.start.callId} (${msg.start.mediaFormat.encoding})`)
      } else if (msg.event === 'media') {
        // Echo caller audio back to the line (replace with ElevenLabs / OpenAI Realtime / custom AI)
        const reply: MediaStreamIncomingMessage = {
          event: 'media',
          streamSid: msg.streamSid,
          media: { payload: msg.media.payload },
        }
        ws.send(JSON.stringify(reply))
      } else if (msg.event === 'dtmf') {
        console.info(`[example] Caller pressed DTMF: ${msg.dtmf.digit}`)
        if (msg.dtmf.digit === '#') {
          ws.send(JSON.stringify({ event: 'hangup', streamSid: msg.streamSid } satisfies MediaStreamIncomingMessage))
        }
      } else if (msg.event === 'stop') {
        console.info(`[example] Stream stopped: ${msg.stop.reason}`)
      }
    },
  },
})

console.info(`[example] Webhook + Media Stream server listening on http://127.0.0.1:${port}`)
