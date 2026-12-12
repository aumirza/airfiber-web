import { defineHandler } from 'nitro/h3'
import { tabTokenHeader } from '@airfiber/protocol'
import { dialer } from '../lib/gateway-client'

export default defineHandler(async (event) => {
  const body = (await event.req.json().catch(() => null)) as { callId?: unknown } | null
  try {
    return await dialer.hangup(body?.callId, event.req.headers.get(tabTokenHeader))
  } catch (error) {
    const err = error as Error & { status?: number }
    return new Response(err.message, { status: err.status ?? 409 })
  }
})
