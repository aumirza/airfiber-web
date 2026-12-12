import { defineHandler } from 'nitro/h3'
import { tabTokenHeader } from '@airfiber/protocol'
import { dialer } from '../lib/gateway-client'

export default defineHandler(async (event) => {
  const body = (await event.req.json().catch(() => null)) as {
    type?: unknown
    sdp?: unknown
    callId?: unknown
  } | null
  if (body?.type !== 'offer' || typeof body.sdp !== 'string' || body.sdp.length > 100_000) {
    return new Response('Expected a WebRTC SDP offer', { status: 400 })
  }
  try {
    return await dialer.offerAudio(body.callId, body.sdp, event.req.headers.get(tabTokenHeader))
  } catch (error) {
    const err = error as Error & { status?: number }
    return new Response(err.message, { status: err.status ?? 409 })
  }
})
