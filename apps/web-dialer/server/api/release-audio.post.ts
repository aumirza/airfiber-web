import { defineHandler } from 'nitro/h3'
import { tabTokenHeader } from '@airfiber/protocol'
import { dialer } from '../lib/gateway-client'

export default defineHandler(async (event) => {
  const body = (await event.req.json().catch(() => null)) as { callId?: unknown } | null
  await dialer.releaseAudio(body?.callId, event.req.headers.get(tabTokenHeader))
  return { ok: true }
})
